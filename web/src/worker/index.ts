/// Credit Union's Worker. It holds no state and signs nothing. Its jobs:
///   /config.json   chain id and contract addresses for the app
///   /rpc           read-only JSON-RPC proxy to our contracts (and Credits' art) only (keeps the provider key private)
///   /unions.json   every Credit Union, summary and slots, read once per block for the whole site (ChainBook);
///                  ?union= just one, which a union page polls instead of the chain
///   /token-batches.json  every token batch ($BALANCE) with its payout, read once for /balance
///   /passes        which of a wallet's Credits a Credit Union takes, in one multicall
///   /activity.json what wallets have done on the site, newest first (the Activity page)
///   /art/...       a Credit's art, read from Jack's art contract once and kept for good in KV (art never changes)
///   /*.bin         the edition's data files, precompressed at build and cached by the browser until they change
///   /opensea/quote cheapest listings that fit a batch (OpenSea as signed Seaport orders, FWA, CreditStrategy)
///   /opensea/credit/:id  one Credit's best OpenSea listing price (mainnet's, as a preview, on testnets)
///   /opensea/credits?ids=  many Credits' best listings at once, from the market book
///   /ens/:address  primary ENS name (always from mainnet), cached a day
/// Every response carries the security headers in `secure()` (headers.ts; the build copies them into _headers for
/// what the asset layer serves on its own).
import { DurableObject } from 'cloudflare:workers';
import { ETH, PERMIT2, POOL_MANAGER, UNIVERSAL_ROUTER, V4_QUOTER, ethPool } from '../shared/v4swap';
import { BaseError, ContractFunctionRevertedError, ccipRequest, createPublicClient, decodeFunctionData, encodeAbiParameters, fallback, hexToBytes, http, keccak256, parseAbiParameters, toHex, type Address, type Hex, parseAbi, parseAbiItem } from 'viem';
import { mainnet } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';
import { normalize } from 'viem/ens';
import { batchAbi, creditsAbi, creditArtAbi, factoryAbi, sweeperAbi, tokenAdapterAbi, unionFormatsAbi } from '../app/abi';
import { setSpareKey, best, bestOrder, bestPage, events, fillFor, quote, scan, type Cand, type Extra, type Listing } from './opensea';
import type { Row } from './market';
import { cacheStore, confirmListing, marketListings, type FwaListing } from './fwa';
import { confirmStrategy, strategyAbi, strategyListings } from './strategy';
import { inks, ratings, loadTable } from './ratings';
import { buyStatement, buyStatements, MAX_STATEMENTS, statementsForSale } from './statements-market';
import { barHoldings, barsForSale, barsOwned } from './bars-market';
import { meltKeep } from './melt-keeper';
import { livesOf, overprintsOf, standingOf } from './statement-history';
import { load, loadScores, match, predicate, type Rules } from './match';
import { cardFor, creditCard, creditsCard, partyCard, rangeCard, ruleLine, timeCard, traitCard, withCard, type Filter } from './og';
import { parseTrait } from '../shared/trait';
import { drawCredit, drawUnion, sample, type CreditFacts, type UnionCard } from './card';
import { printOf, type Rect } from './print';
import { readActivity, readBarActivity, readSaleActivity, readSwapActivity, type Activity } from './activity';
import { keyOf, ruleFor } from '../shared/layout';
import { ALWAYS, CSP, HSTS } from './headers';
import { fromJson, toJson } from '../shared/json';
import { idsKey } from '../shared/ids';
import { keep, type Kept } from './keeper';
import { pictureMessage, pictureRecord } from '../shared/picture-save';
import { gzip, pictureRows, rowsOf, wallOf } from './slice';
import { shared } from './shared';

interface RateLimit {
  limit(o: { key: string }): Promise<{ success: boolean }>;
}

interface Env {
  ASSETS: Fetcher;
  CHAIN_ID: string;
  CREDITS: Address;
  FACTORY: Address;
  SWEEPER: Address;
  RATINGS?: Address;
  STATEMENTS?: string;
  OPENSEA_SLUG: string;
  OPENSEA_API_KEY?: string;
  OPENSEA_API_KEY_2?: string; // tried when the first is rate limited
  RPC_URL?: string;
  FALLBACK_RPC: string;
  ACTIVITY_MIRROR?: string; // local dev only: serve /activity.json from this URL
  /// Mainnet RPC for ENS when the app runs on another chain. Defaults to RPC_URL on mainnet.
  ENS_RPC?: string;
  /// The keeper's private key (keeper.ts), a secret. Unset: the keeper does nothing.
  KEEPER_KEY?: string;
  /// The most the keeper pays for gas, in gwei (base fee); above it, it waits.
  KEEPER_MAX_GWEI?: string;
  RL_RPC?: RateLimit;
  RL_QUOTE?: RateLimit;
  /// Listings priced by /opensea/buyquote, one by one.
  RL_FILL?: RateLimit;
  RL_MISC?: RateLimit;
  RL_ART?: RateLimit;
  /// Plans (/plan/<id>): a design's 80 Credits in slot order and who buys and deposits which. Unset: plans are off.
  PLANS?: KVNamespace;
  /// Buy locks for Picture unions (locks.ts), one object per union.
  LOCKS?: DurableObjectNamespace<import('./locks').BuyLocks>;
  MARKET?: DurableObjectNamespace<import('./market').MarketBook>;
  /// The chain read once for the whole site: the union index and the Activity feed (ChainBook, below).
  CHAIN?: DurableObjectNamespace<ChainBook>;
  /// FWA's marketplace on mainnet: a second Buy Credits source. Empty to turn it off.
  FWA_MARKET?: string;
  /// UnionFormats: where each union's creator picks its Statement format. Zero until deployed.
  FORMATS?: string;
  /// Token unions (TokenAdapter's factory, the adapter, that factory's UnionFormats). Empty until deployed.
  TOKEN_FACTORY?: string;
  TOKEN_ADAPTER?: string;
  /// Our keeper's wallet, which converts full batches and pays members: pages name it as ours.
  TOKEN_KEEPER?: string;
  TOKEN_FORMATS?: string;
  /// The token factory's own Sweeper (a Sweeper deposits into one factory). Empty until deployed.
  TOKEN_SWEEPER?: string;
  /// The $CC engine's Core (cc.artcoins.art), whose controller of the moment sells its pile (read from Core, since
  /// $CC swaps controllers: V1 then V2). Set only with a SWEEPER and TOKEN_SWEEPER that have sweepEvery and buyEvery:
  /// every Buy then offers the pile's Credits too, and the swap box's Credits to ETH sells at its bid.
  CC_CORE?: string;
  /// Credit Union's InstantVault: pays $BALANCE now for Credits it puts in a token union in its own name (the swap
  /// box's instant Credits to $BALANCE and to ETH). Unset: Credits wait for their batch as before.
  INSTANT_VAULT?: string;
  /// BALANCE's Uniswap pool for /tokens Buy and Sell: the token, the pool's fee, tick spacing and hooks (the launch picks
  /// them), and our slice of each swap's output (bps, capped at 5%) and where it goes. Unset: no Buy or Sell.
  BALANCE_TOKEN?: string;
  BALANCE_POOL_FEE?: string;
  BALANCE_POOL_TICK_SPACING?: string;
  BALANCE_POOL_HOOKS?: string;
  SWAP_FEE_BPS?: string;
  SWAP_FEE_TO?: string;
  /// The Bars edition (a Bar keeps its $BALANCE in its own vault and melts back into everything there), BarRouter (a Bar
  /// from ETH, and listed Bars melted for their $BALANCE), the edition's OpenSea slug and the block it was deployed at.
  /// BAR_BUYER is the edition's own fee-free ETH checkout; once set, ETH mints go through it instead of the router.
  /// BARS_EDITION alone is enough to show Bars: without a router or checkout, ETH buys listed Bars and $BALANCE mints.
  /// BARS_PUBLIC_AT (unix seconds): until then only a wallet list can mint, so the box sends minting to the edition's
  /// own page and mints here from that time on. Unset: anyone can mint from the start.
  /// BARS_EDITION unset: no Bars in the swap box.
  BARS_EDITION?: string;
  BAR_ROUTER?: string;
  BAR_BUYER?: string;
  BARS_SLUG?: string;
  BARS_FROM_BLOCK?: string;
  BARS_PUBLIC_AT?: string;
  /// The melt keeper's own wallet (secret): buys Bars listed below the $BALANCE inside, melts and sells, and keeps
  /// what that makes. MELT_MIN_PROFIT_WEI is the least worth a transaction after gas (default 0.002 ETH).
  MELT_KEEPER_KEY?: string;
  MELT_MIN_PROFIT_WEI?: string;
  /// CreditStrategy (nftstrategy.fun) on mainnet: the Credits it holds for sale are a third Buy Credits source.
  /// Empty to turn it off.
  STRATEGY?: string;
  /// Dev only (localhost): JSON [{ "id": "123", "price": "<wei>", "source": "fwa" | "strategy" | "opensea" }] shown as listings.
  DEV_FAKE_LISTINGS?: string;
  /// DEV_MARKET_FROM, on localhost only: read the market book from this site, so a local copy of the chain has real
  /// listings to price without running OpenSea's feed. Locally with an empty book, the live site's book is read anyway.
  DEV_MARKET_FROM?: string;
}

/// Exactly what viem's public client needs for readContract, simulateContract and waitForTransactionReceipt.
/// Wallet transactions go through the wallet's own provider, never here.
const RPC_METHODS = new Set([
  'eth_chainId',
  'eth_blockNumber',
  'eth_call',
  'eth_getTransactionReceipt',
  'eth_getTransactionByHash',
  'eth_getBlockByNumber',
  'eth_getBalance', // a bidder's own ETH, shown under the bid box
]);
/// A full sweep's simulation is the biggest body: 40 Seaport orders are ~65 KB of calldata, ~130 KB as hex.
const MAX_RPC_BODY = 200_000;
const MAX_CALL_BYTES = 96_000;
const MAINNET_CREDITS: Address = '0x97630aA70AB14ed9883B41dAfccBc11349723043';
const MAX_RPC_BATCH = 50;
/// The mainnet factory's deploy block (contracts/DEPLOY.md); /activity.json scans from here.
const ACTIVITY_FROM = 26_072_342n;
/// The token factory's deploy block (2026-10-14): its activity scan starts there, not at the first factory's.
const TOKEN_ACTIVITY_FROM = 26_193_327n;
/// Swap box swaps carry SITE_TAG from 2026-10-28 on; their scan starts just before.
const SWAP_ACTIVITY_FROM = 26_293_000n;
/// The InstantVault's deploy block (2026-10-22): its sales are read from here.
const SALE_ACTIVITY_FROM = 26_252_590n;
/// Statement buys and redeems carry SITE_TAG from 2026-10-29 on; their scan starts just before.
const TAGGED_ACTIVITY_FROM = 26_298_900n;
/// Credits ever minted; ids outside 1..SUPPLY are refused before any RPC.
const SUPPLY = 122_154;
const inSupply = (id: number) => Number.isInteger(id) && id >= 1 && id <= SUPPLY;

/// The site's home. The old domains (OLD_HOSTS) redirect here.
/// Seaport 1.6: on a local fork only, /rpc serves its eth_call too, so a Statement buy's pre-check runs there (on the
/// live site that read falls back to the wallet).
const SEAPORT_ADDR = '0x0000000000000068F116a894984e2DB1123eB395';
const OLD_HOSTS = new Set(['creditunion.party', 'eighty.fun', 'www.eighty.fun', 'eighty.rhps.fun']);
const SITE_HOST = 'creditunion.fun';
const rpcUrl = (env: Env) => env.RPC_URL || env.FALLBACK_RPC;
/// RPC_URL is a local copy of mainnet (pnpm chain:fork). It answers as chain 1, so nothing may fall back to a real
/// mainnet node (whose answers would say the copy's contracts don't exist), and it can take minutes to fetch cold
/// state, so it gets time.
const localRpc = (env: Env) => /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(env.RPC_URL ?? '');
const rpcTimeout = (env: Env, ms: number) => (localRpc(env) ? 300_000 : ms);
/// The RPCs to try in order: the paid one, then the public one.
const rpcList = (env: Env) => (localRpc(env) ? [env.RPC_URL!] : [...new Set([env.RPC_URL, env.FALLBACK_RPC].filter((u): u is string => !!u))]);
/// The public node behind the paid RPC, for when the paid key is over its limit, refused or down.
const hasFallback = (env: Env) => !!env.RPC_URL && !!env.FALLBACK_RPC && env.RPC_URL !== env.FALLBACK_RPC && !localRpc(env);
const rpcTransport = (env: Env) =>
  hasFallback(env) ? fallback([http(env.RPC_URL, { timeout: 8_000 }), http(env.FALLBACK_RPC, { timeout: 8_000 })]) : http(rpcUrl(env), { timeout: rpcTimeout(env, 8_000) });
/// Listing scans in progress, per batch, so a burst of quotes costs one scan.
const inflight = new Map<string, Promise<Awaited<ReturnType<typeof scan>>>>();
// No request batching here: viem's batch scheduler is shared across concurrent requests in one isolate, and a
// promise resolved in another request's context is cancelled when that request ends (the Worker then "hangs").
// This client doesn't follow CCIP-Read (ccipRead: false): a contract a caller picks (a smart wallet checking a
// signature) could answer OffchainLookup and have the Worker fetch a URL of its choosing. The ENS clients follow it
// only to Coinbase's gateway (namesCcip), which serves base.eth and cb.id names; any other gateway is refused.
const client = (env: Env) => createPublicClient({ transport: rpcTransport(env), ccipRead: false });
const CCIP_HOSTS = new Set(['api.coinbase.com']);
const namesCcip = {
  request: (p: Parameters<typeof ccipRequest>[0]) => {
    const urls = p.urls.filter((u) => {
      try {
        return new URL(u).protocol === 'https:' && CCIP_HOSTS.has(new URL(u).host);
      } catch {
        return false;
      }
    });
    if (!urls.length) throw new Error('offchain name served by a gateway this site doesn’t follow');
    // ccipRequest's fetch has no timeout of its own: five seconds, like the RPC
    return Promise.race([ccipRequest({ ...p, urls }), new Promise<never>((_, no) => setTimeout(() => no(new Error('gateway timed out')), 5_000))]);
  },
};
const isDev = (url: URL) => url.hostname === 'localhost' || url.hostname === '127.0.0.1';

/// What never changes (a Credit's art, its seed) or changes slowly (an ENS name, with `ttl`), kept once in KV for
/// every data center: the colo cache is per data center, so without this each of them reads the chain for the same
/// thing. Misses and failures are nothing, never an error.
async function keptGet(env: Env, key: string): Promise<string | null> {
  return env.PLANS ? env.PLANS.get(key, { cacheTtl: 3600 }).catch(() => null) : null;
}
async function keptPut(env: Env, key: string, value: string | Uint8Array, ttl?: number): Promise<void> {
  await env.PLANS?.put(key, value, ttl ? { expirationTtl: ttl } : undefined).catch(() => {});
}
/// A drawn image kept in KV (a link card): drawn once for every data center, not once per data center.
async function keptPng(env: Env, key: string): Promise<ArrayBuffer | null> {
  return env.PLANS ? env.PLANS.get(key, { type: 'arrayBuffer', cacheTtl: 3600 }).catch(() => null) : null;
}

/// Responses whose body is already compressed (serveBin): passed on as they are, not encoded again.
const precompressed = new WeakSet<Response>();
/// A gzipped body (slice.ts) as the client takes it: as it is, or unzipped for a client that doesn't take gzip and on
/// localhost (the dev server can't pass a precompressed body on). Cloudflare leaves application/octet-stream alone.
function gzipped(req: Request, url: URL, body: ArrayBuffer, cache: string): Response {
  const headers = { 'content-type': 'application/octet-stream', 'cache-control': cache, vary: 'accept-encoding' };
  if (isDev(url) || !/\bgzip\b/.test(req.headers.get('accept-encoding') ?? '')) return new Response(new Blob([body]).stream().pipeThrough(new DecompressionStream('gzip')), { headers });
  const res = new Response(body, { headers: { ...headers, 'content-encoding': 'gzip' }, encodeBody: 'manual' });
  precompressed.add(res);
  return res;
}

function secure(res: Response, url: URL) {
  const h = new Headers(res.headers);
  for (const [k, v] of ALWAYS) h.set(k, v);
  if (!isDev(url)) {
    h.set('strict-transport-security', HSTS);
    if (!h.has('content-security-policy')) h.set('content-security-policy', CSP);
  }
  return new Response(res.body, { status: res.status, headers: h, encodeBody: precompressed.has(res) ? 'manual' : 'automatic' });
}

const text = (s: string, status: number) => new Response(s, { status });

/// Rate-limit key: the IPv4 address, or the /64 for IPv6 (one home gets a whole /64, so keying on the full
/// address would hand an attacker 2^64 fresh limits).
function ipKey(ip: string) {
  if (!ip.includes(':')) return ip;
  const [a, b = ''] = ip.split('::');
  const head = a ? a.split(':') : [];
  const tail = b ? b.split(':') : [];
  const groups = [...head, ...Array<string>(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail];
  return `${groups.slice(0, 4).map((g) => g.padStart(4, '0')).join(':')}::/64`;
}

/// Read a body of at most `max` bytes, whatever the headers claim; null if it is larger.
async function readBody(req: Request, max: number): Promise<string | null> {
  if (Number(req.headers.get('content-length') ?? 0) > max) return null;
  const reader = req.body?.getReader();
  if (!reader) return '';
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  const all = new Uint8Array(size);
  let off = 0;
  for (const p of parts) {
    all.set(p, off);
    off += p.byteLength;
  }
  return new TextDecoder().decode(all);
}

/// SHA-256 of a string, as hex: a short cache key for a long query.
async function sha(s: string): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/// Charges `n` hits to the caller's limit; true if any of them is over.
async function limited(rl: RateLimit | undefined, req: Request, n = 1) {
  if (!rl || n < 1) return false;
  const key = ipKey(req.headers.get('cf-connecting-ip') ?? 'anon');
  try {
    const r = await Promise.all(Array.from({ length: n }, () => rl.limit({ key })));
    return r.some((x) => !x.success);
  } catch {
    return false;
  }
}

/// An error fit for a response body: short, with no URL or key in it. viem's messages carry the RPC URL (and so
/// the provider key) on 429s and timeouts, so only its shortMessage is used, and scrubbed anyway.
export function safeError(e: unknown): string {
  const raw = (e as { shortMessage?: unknown } | null)?.shortMessage ?? (e as Error | null)?.message ?? e;
  const s = (typeof raw === 'string' ? raw : '')
    .split('\n')[0]
    .replace(/https?:\/\/\S+/g, '<url>')
    .replace(/[A-Za-z0-9_-]{32,}/g, (m) => (/^0x[0-9a-fA-F]+$/.test(m) ? m : '<key>')) // keep addresses and hashes
    .trim()
    .slice(0, 200);
  return s || 'Upstream error';
}

/// Cross-site pages may not drive our endpoints, even fire-and-forget.
function sameSite(req: Request) {
  const s = req.headers.get('sec-fetch-site');
  return s === null || s === 'same-origin' || s === 'none';
}
export { BuyLocks } from './locks';
export { MarketBook } from './market';

const handler = {
  async fetch(req, env, ctx): Promise<Response> {
    setSpareKey(env.OPENSEA_API_KEY_2);
    const url = new URL(req.url);
    // The old domains send pages to the new one (same path), so shared links keep working.
    if (OLD_HOSTS.has(url.hostname))
      return Response.redirect(`https://${SITE_HOST}${url.pathname}${url.search}`, 301);
    let res: Response;
    try {
      res = await handle(req, env, ctx, url);
    } catch (e) {
      // Never let a stack trace or an RPC URL out; the class of error is enough to debug.
      const msg = safeError(e);
      console.error('worker error', url.pathname, msg);
      res = new Response(`worker error: ${msg}`, { status: 500 });
    }
    return secure(res, url);
  },

  // Every 5 minutes: the keeper (keeper.ts), once KEEPER_KEY is set.
  async scheduled(_event, env, ctx) {
    // The market book, kept live each minute (keepMarket).
    ctx.waitUntil(keepMarket(env, ctx).catch((e) => console.error('[market] update failed', safeError(e))));
    // $BALANCE's price in its pool, each minute (1,440 KV writes a day: Workers Paid includes a million a month), for
    // the chart on /balance; each read of the chart adds the swaps since.
    ctx.waitUntil(recordPrice(env).catch((e) => console.error('[price] record failed', safeError(e))));
    // What 1 BALANCE costs, once an hour, for the chart on /balance.
    if (new Date(_event.scheduledTime).getUTCMinutes() === 0) ctx.waitUntil(recordBalance(env).catch((e) => console.error('[balance] record failed', safeError(e))));
    // The keeper runs every 5 minutes, as before.
    if (new Date(_event.scheduledTime).getUTCMinutes() % 5 !== 0) return;
    const bars = barsConfig(env), pool = balanceConfig(env);
    if (env.MELT_KEEPER_KEY && bars?.router && pool && env.OPENSEA_API_KEY && env.BARS_SLUG) {
      const osKey = env.OPENSEA_API_KEY, slug = env.BARS_SLUG, router = bars.router;
      ctx.waitUntil(
        meltKeep({
          key: env.MELT_KEEPER_KEY,
          chainId: Number(env.CHAIN_ID),
          transport: rpcTransport(env),
          router,
          edition: bars.edition,
          pool: ethPool(pool.token, pool.pool),
          maxGwei: Number(env.KEEPER_MAX_GWEI) || 20,
          minProfit: BigInt(env.MELT_MIN_PROFIT_WEI ?? '2000000000000000'),
          listings: async () => barsForSale(osKey, slug, bars.edition, await barHoldings(client(env) as never, bars.edition, BigInt(bars.fromBlock))) as never,
          fill: (l) => fillFor(osKey, l.hash, l.protocol, router),
        }).catch((e) => console.error('[melt] run failed', safeError(e))),
      );
    }
    if (!env.KEEPER_KEY) return;
    ctx.waitUntil(
      keep({
        key: env.KEEPER_KEY,
        chainId: Number(env.CHAIN_ID),
        factory: env.FACTORY as Address,
        maxGwei: Number(env.KEEPER_MAX_GWEI) || 20,
        transport: rpcTransport(env),
        unions: () => unionList(env) as Promise<Kept[]>,
        payouts: new Date(_event.scheduledTime).getUTCMinutes() === 0, // failed payouts: on the hour
      }).catch((e) => console.error('[keeper] run failed', safeError(e))),
    );
  },
} satisfies ExportedHandler<Env>;
export default handler;

/// Every Activity row (newest first) with plans' unions left out until they fill. Read once for the site by the
/// ChainBook, fresh for FEED_MS in this isolate and this data center (the colo cache), then read again behind the
/// response while a copy up to FEED_KEEP old goes out, so /activity.json's slices never rescan and never parse the
/// whole feed per request. Without the ChainBook, this data center reads it itself. Two small parts of it are kept the
/// same way (feedParts), so the asks every page makes never read the whole feed: `recent`, the newest rows (the bar on
/// every page, /activity's first page), and `bids`, every bid (the outbid alert, bid counts).
type FeedPart = 'all' | 'recent' | 'bids';
/// Rows in the `recent` part: /activity's page, one more so a slice of it knows if there's more.
const RECENT_ROWS = 100;
const feedParts = (items: Activity[]) => ({ recent: JSON.stringify(items.slice(0, RECENT_ROWS + 1)), bids: JSON.stringify(items.filter((x) => x.kind === 'bid')) });
const feedMemo: Record<FeedPart, { got: number; at: number; items: Activity[] } | null> = { all: null, recent: null, bids: null };
const feedRead: Record<FeedPart, ReturnType<typeof shared<Activity[]>>> = { all: shared(), recent: shared(), bids: shared() };
async function activityAll(env: Env, url: URL, ctx: ExecutionContext, part: FeedPart = 'all'): Promise<Activity[]> {
  const memo = feedMemo[part];
  if (memo && Date.now() - memo.got < FEED_MS) return memo.items;
  // This data center's copy, when another isolate here read one since: `x-got` is when that isolate read it.
  const key = new Request(`${url.origin}/activity-${part}/v3`);
  const hit = await caches.default.match(key);
  const got = Number(hit?.headers.get('x-got')), at = Number(hit?.headers.get('x-read-at'));
  if (hit && got && at && (!feedMemo[part] || got > feedMemo[part]!.got)) feedMemo[part] = { got, at, items: feedMemo[part]?.at === at ? feedMemo[part]!.items : ((await hit.json()) as Activity[]) };
  if (feedMemo[part] && Date.now() - feedMemo[part]!.got < FEED_MS) return feedMemo[part]!.items;
  const read = feedRead[part](ctx, async () => {
    let v: { at: number; body: string };
    const book = chainBook(env);
    try {
      if (!book) throw new Error('no ChainBook');
      v = await book.activity(BOOK_MS, part);
    } catch (e) {
      if (book) console.warn('[chain] feed read here', safeError(e));
      const items = await activityItems(env, caches.default, `${url.origin}/activity-state/${env.FACTORY.toLowerCase()}`);
      v = { at: Date.now(), body: part === 'all' ? JSON.stringify(items) : feedParts(items)[part] };
    }
    const got = Date.now();
    ctx.waitUntil(caches.default.put(key, new Response(v.body, { headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${FEED_KEEP / 1000}`, 'x-read-at': String(v.at), 'x-got': String(got) } })));
    const items = JSON.parse(v.body) as Activity[];
    feedMemo[part] = { got, at: v.at, items };
    return items;
  });
  // A copy up to FEED_KEEP old, this isolate's or this data center's, goes out at once; the read runs behind it.
  const kept = feedMemo[part];
  if (kept && Date.now() - kept.got < FEED_KEEP) {
    void read.catch(() => {}); // shared keeps it going
    return kept.items;
  }
  return read;
}

/// Bar mints and melts in the feed: the latest few. Every one made anywhere still moves the ticker, but thousands made on
/// the edition's own page don't push Credit Union's own sales, swaps and unions off Activity.
const BAR_ROWS = 10;

/// The feed read from the chain: the scan state lives in `store` (the colo cache, or the ChainBook's storage).
async function activityItems(env: Env, store: Cache, stateKey: string): Promise<Activity[]> {
  const c = client(env);
  // Mainnet scans from the factory's deploy block; elsewhere, the last ~2 weeks.
  const from = env.CHAIN_ID === '1' ? ACTIVITY_FROM : (await c.getBlockNumber()) - 100_000n;
  const cfg = { credits: env.CREDITS, from: from < 0n ? 0n : from };
  const tokens = addrOrNull(env.TOKEN_FACTORY);
  const bal = balanceConfig(env);
  const poolId = bal && keccak256(encodeAbiParameters(parseAbiParameters('address, address, uint24, int24, address'), [ETH, bal.token, bal.pool.fee, bal.pool.tickSpacing, bal.pool.hooks]));
  const vault = addrOrNull(env.INSTANT_VAULT), statements = addrOrNull(env.STATEMENTS);
  const bars = barsConfig(env);
  // Token unions, the swap box's swaps, the sales and Bars keep their own scan states; the lists merge newest first.
  const [main, more, swaps, sales, barRows] = await Promise.all([
    readActivity(c as never, store, stateKey, { ...cfg, factory: env.FACTORY, sweeper: hasSweeper(env) ? env.SWEEPER : null }),
    tokens ? readActivity(c as never, store, `${stateKey}/tokens/${tokens.toLowerCase()}/from-deploy`, { ...cfg, from: env.CHAIN_ID === '1' ? TOKEN_ACTIVITY_FROM : cfg.from, factory: tokens, sweeper: tokenSweeper(env) }) : Promise.resolve([]),
    bal && poolId ? readSwapActivity(c as never, store, `${stateKey}/swaps/${poolId}`, { poolId, token: bal.token, feeBps: bal.feeBps, from: env.CHAIN_ID === '1' ? SWAP_ACTIVITY_FROM : cfg.from }).catch(() => []) : Promise.resolve([]),
    vault || statements
      ? readSaleActivity(c as never, store, `${stateKey}/sales`, { vault, statements, token: bal?.token ?? null, from: env.CHAIN_ID === '1' ? SALE_ACTIVITY_FROM : cfg.from, tagged: env.CHAIN_ID === '1' ? TAGGED_ACTIVITY_FROM : cfg.from }).catch(() => [])
      : Promise.resolve([]),
    bars ? readBarActivity(c as never, store, `${stateKey}/bars/${bars.edition}`, { edition: bars.edition, from: BigInt(bars.fromBlock) }).catch(() => []) : Promise.resolve([]),
  ]);
  // A token batch's burn converts it into BALANCE: said so, not as a Statement made.
  const converts = more.map((x) => (x.kind === 'burned' ? { ...x, kind: 'converted' as const } : x));
  // A sale to the InstantVault puts its Credits in a union in the vault's name: the sale says so once, as the seller's,
  // with the union's name.
  const sold = new Set(sales.flatMap((x) => (x.kind === 'sold' ? [x.tx] : [])));
  const names = new Map(more.flatMap((x) => (x.union && x.name ? [[x.union.toLowerCase(), x.name] as const] : [])));
  const extra = [
    ...converts.filter((x) => !(x.kind === 'deposited' && sold.has(x.tx))),
    ...swaps,
    ...sales.map((x) => (x.union ? { ...x, name: names.get(x.union.toLowerCase()) ?? x.name } : x)),
    ...barRows.slice(0, BAR_ROWS),
  ];
  const items = extra.length ? [...main, ...extra].sort((a, b) => b.block - a.block || b.i - a.i) : main;
  // A plan's union stays out of Activity until it fills.
  const hidden = await hiddenUnions(env);
  const filling = new Set<string>();
  await Promise.all(
    [...hidden].map(async (a) => {
      const s = (await c.readContract({ address: a as Address, abi: batchAbi, functionName: 'summary' }).catch(() => null)) as { count: bigint } | null;
      if (!s || Number(s.count) < 80) filling.add(a);
    }),
  );
  return filling.size ? items.filter((x) => !x.union || !filling.has(x.union.toLowerCase())) : items;
}

/// Burn day's hold: the PLANS key `burns-open` is "1" (open now) or a unix time (open from then, and every union page
/// counts down to it). Unset: held, no time yet. The page keeps Convert Union to Statement disabled while held (anyone can still call
/// assemble() directly; the keeper never burns). No deploy needed:
///   pnpm wrangler kv key put --binding PLANS burns-open 1790902800 --remote
async function burnsOpen(env: Env): Promise<{ open: boolean; at: number | null }> {
  const v = (await env.PLANS?.get('burns-open', { cacheTtl: 30 })) ?? '';
  if (v === '1') return { open: true, at: null };
  const at = /^\d{10}$/.test(v) ? Number(v) : null;
  return { open: at !== null && Date.now() / 1000 >= at, at };
}

/// The keeper's address, never its key, at /burns: so its gas money can be checked before burn day.
let keeperAddr: Address | null | undefined;
const keeperOf = (env: Env) =>
  keeperAddr !== undefined
    ? keeperAddr
    : (keeperAddr = /^0x[0-9a-fA-F]{64}$/.test(env.KEEPER_KEY ?? '') ? privateKeyToAccount(env.KEEPER_KEY as Hex).address : null);

/// Chain and addresses for the app: at /config.json, and written into every page the Worker serves (#config).
const publicConfig = (env: Env) => ({
  chainId: Number(env.CHAIN_ID),
  credits: env.CREDITS,
  factory: env.FACTORY,
  sweeper: env.OPENSEA_API_KEY && !/^0x0+$/.test(env.SWEEPER ?? '0x0') ? env.SWEEPER : null,
  ratings: env.RATINGS && !/^0x0+$/.test(env.RATINGS) ? env.RATINGS : null,
  fwaMarket: addrOrNull(env.FWA_MARKET),
  formats: addrOrNull(env.FORMATS),
  statements: addrOrNull(env.STATEMENTS),
  tokenFactory: addrOrNull(env.TOKEN_FACTORY),
  tokenAdapter: addrOrNull(env.TOKEN_ADAPTER),
  tokenKeeper: addrOrNull(env.TOKEN_KEEPER),
  tokenFormats: addrOrNull(env.TOKEN_FORMATS),
  tokenSweeper: env.OPENSEA_API_KEY ? tokenSweeper(env) : null,
  ccCore: addrOrNull(env.CC_CORE),
  instantVault: addrOrNull(env.INSTANT_VAULT),
  balance: balanceConfig(env),
  bars: barsConfig(env),
  ...(localRpc(env) ? { fork: true } : {}),
});

/// Bars for the swap box, once BARS_EDITION names the edition (and $BALANCE trades, which minting needs). The router
/// and the edition's checkout are each optional; `publicAt` is when minting stops being for a wallet list alone.
function barsConfig(env: Env) {
  const edition = addrOrNull(env.BARS_EDITION), router = addrOrNull(env.BAR_ROUTER);
  if (!edition || !addrOrNull(env.BALANCE_TOKEN)) return null;
  const buyer = addrOrNull(env.BAR_BUYER);
  return {
    edition: edition.toLowerCase() as Address,
    router: router ? (router.toLowerCase() as Address) : null,
    buyer: buyer ? (buyer.toLowerCase() as Address) : null,
    fromBlock: String(Number(env.BARS_FROM_BLOCK ?? 0) || 0),
    publicAt: Number(env.BARS_PUBLIC_AT ?? 0) || 0,
  };
}

/// BALANCE and its pool for /tokens Buy and Sell, once BALANCE_TOKEN names it; our slice only with somewhere to send it.
function balanceConfig(env: Env) {
  // Lowercase: a var pasted with a bad checksum would otherwise fail in every visitor's swap encoding.
  const low = (a: Address | null) => (a ? (a.toLowerCase() as Address) : null);
  const token = low(addrOrNull(env.BALANCE_TOKEN));
  if (!token) return null;
  const feeTo = low(addrOrNull(env.SWAP_FEE_TO));
  const bps = Math.min(Math.max(Math.floor(Number(env.SWAP_FEE_BPS ?? 0) || 0), 0), 500);
  return {
    token,
    pool: { fee: Number(env.BALANCE_POOL_FEE ?? 3000), tickSpacing: Number(env.BALANCE_POOL_TICK_SPACING ?? 60), hooks: low(addrOrNull(env.BALANCE_POOL_HOOKS)) ?? ETH },
    feeBps: feeTo ? bps : 0,
    feeTo,
  };
}
/// What /tokens Buy and Sell read through /rpc: the token, Uniswap's quoter, Permit2 and the router (its swaps simulate).
const swapTargets = (env: Env) => (addrOrNull(env.BALANCE_TOKEN) ? [addrOrNull(env.BALANCE_TOKEN), V4_QUOTER, PERMIT2, UNIVERSAL_ROUTER] : []);

/// /edition/match answers kept per isolate: the edition never changes within a deploy, and every visitor of /unions
/// asks for the same cards' examples.
const matchMemo = new Map<string, Awaited<ReturnType<typeof match>>>();
/// A /edition/match body as the matcher's Rules (and page); throws on anything out of range.
function matchRules(b: Record<string, unknown>): { rules: Rules; page: number } {
  const int = (k: string, min: number, max: number, dflt: number) => {
    const v = b[k];
    if (v === undefined || v === null) return dflt;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw 0;
    return v;
  };
  const list = Array.isArray(b.list) ? b.list : [];
  if (list.length > 200 || list.some((x) => typeof x !== 'number' || !Number.isInteger(x) || x < 1 || x > 1e7)) throw 0;
  return {
    rules: {
      palettes: int('palettes', 0, 0xffff, 0),
      prints: int('prints', 0, 63, 0),
      weights: int('weights', 0, 15, 0),
      eights: int('eights', 0, 0x7fffffff, 0),
      minuteFrom: int('minuteFrom', -1, 4000, -1),
      minuteTo: int('minuteTo', -1, 4000, -1),
      idFrom: int('idFrom', 0, 1e7, 0),
      idTo: int('idTo', 0, 1e7, 0),
      minScore: int('minScore', 0, 8000, 0),
      maxScore: int('maxScore', 0, 8000, 0),
      list: list as number[],
      paidFrom: int('paidFrom', 0, 0xffffffff, 0),
      paidTo: int('paidTo', 0, 0xffffffff, 0),
      bitsFrom: int('bitsFrom', 0, 256, 0),
      bitsTo: int('bitsTo', 0, 256, 0),
    },
    page: int('page', -1, 2000, -1),
  };
}

async function handle(req: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  if (url.pathname === '/burns') return Response.json({ ...(await burnsOpen(env)), keeper: keeperOf(env) }, { headers: { 'cache-control': 'public, max-age=15' } });
  if (url.pathname === '/config.json') return Response.json(publicConfig(env), { headers: { 'cache-control': 'public, max-age=60' } });

  if (url.pathname === '/rpc') return rpc(req, env, url, ctx);

  // Every Credit Union with its summary and slots, one cached read for everyone (the lists, profiles, Credit pages).
  // ?union=0x…: just that one, { at, union } (null when the index doesn't have it), which a union page polls instead
  // of the chain.
  if (url.pathname === '/unions.json') {
    if (req.method !== 'GET' || !sameSite(req)) return text('forbidden', 403);
    const fresh = url.searchParams.has('fresh'); // after the reader's own transaction: skip the cache
    if (fresh && (await limited(env.RL_MISC, req))) return text('slow down', 429);
    try {
      const v = await unionIndex(env, url, ctx, fresh);
      const one = url.searchParams.get('union');
      const body = one ? oneUnion(v, one) : v.body;
      return new Response(body, { headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${INDEX_MS / 1000}` } });
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502, headers: { 'cache-control': 'no-store' } });
    }
  }

  // Every token batch with its payout, one cached read for /balance (and the pages that look a Credit up in a batch).
  if (url.pathname === '/token-batches.json') {
    if (req.method !== 'GET' || !sameSite(req)) return text('forbidden', 403);
    const fresh = url.searchParams.has('fresh'); // after the reader's own transaction: skip the cache
    if (fresh && (await limited(env.RL_MISC, req))) return text('slow down', 429);
    try {
      const v = await tokenIndex(env, url, ctx, fresh);
      return new Response(v.body, { headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${INDEX_MS / 1000}` } });
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502, headers: { 'cache-control': 'no-store' } });
    }
  }

  // Which of a wallet's Credits a Credit Union would take (Batch.passes), all in one multicall: a holder of
  // hundreds would otherwise make hundreds of RPC calls per page.
  if (url.pathname === '/passes') {
    if (req.method !== 'POST' || !sameSite(req)) return text('forbidden', 403);
    if (await limited(env.RL_MISC, req)) return text('slow down', 429);
    let batch: string, ids: bigint[];
    try {
      const raw = await readBody(req, 64_000);
      if (raw === null) return text('too large', 413);
      const b = JSON.parse(raw) as { batch?: unknown; ids?: unknown };
      batch = String(b.batch ?? '').toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(batch) || !Array.isArray(b.ids) || b.ids.length > 2000) throw 0; // the biggest wallet holds 1,348
      ids = b.ids.map((x) => {
        if (typeof x !== 'string' || !/^\d{1,6}$/.test(x) || !inSupply(Number(x))) throw 0;
        return BigInt(x);
      });
    } catch {
      return text('bad request', 400);
    }
    // Each ~50 Credits is one eth_call upstream: counted against the RPC limit like /rpc's calls.
    if (await limited(env.RL_RPC, req, Math.ceil(ids.length / 50))) return text('slow down', 429);
    if (!(await isBatch(env, url, batch as Address))) return text('not a batch', 404);
    try {
      const c = client(env);
      const contracts = ids.map((id) => ({ address: batch as Address, abi: batchAbi, functionName: 'passes', args: [id] }) as const);
      const res = hasMulticall(env)
        ? await c.multicall({ contracts, allowFailure: false, multicallAddress: MULTICALL3, batchSize: 8_192 })
        : await Promise.all(contracts.map((x) => c.readContract(x)));
      return Response.json({ ok: res }, { headers: { 'cache-control': 'no-store' } });
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502, headers: { 'cache-control': 'no-store' } });
    }
  }

  // Data files; any other .bin (og/font.bin) is the plain asset, as before these came through here.
  if (url.pathname.endsWith('.bin')) {
    const binFile = url.pathname.match(/^\/((?:wall\/\d{1,3})|[a-z-]+)\.bin$/);
    const res = binFile && (req.method === 'GET' || req.method === 'HEAD') ? await serveBin(req, env, url, binFile[1]) : null;
    return res ?? env.ASSETS.fetch(req);
  }

  // Design-time counts: how many Credits in the edition satisfy a rule set.
  // { many: [rules…] } (up to 50): each answered in turn, as { many: [answer…] }, for a page that needs several (the
  // union cards' examples) in one request.
  // GET ?q=<the same JSON> answers the same, kept a day at the edge and by the browser (?v= names the edition files).
  if (url.pathname === '/edition/match') {
    const get = req.method === 'GET';
    if ((!get && req.method !== 'POST') || !sameSite(req)) return text('forbidden', 403);
    const q = get ? (url.searchParams.get('q') ?? '') : '';
    const v = (url.searchParams.get('v') ?? '').slice(0, 200).replace(/[^0-9a-f.]/g, '');
    // Which rating table rule checks use (the factory's now) is part of an answer: the edge keeps it under that too.
    const edge = get && q.length <= 12_000 ? new Request(`${url.origin}/edition/match-cache/v1/${v}/${(await liveTable(env)) ? 'live' : 'first'}/${await sha(q)}`) : null;
    const hit = edge && (await caches.default.match(edge));
    if (hit) return hit;
    if (await limited(env.RL_MISC, req)) return text('slow down', 429);
    let asks: { rules: Rules; page: number; key: string }[];
    let many = false;
    try {
      const raw = get ? (q.length <= 12_000 ? q : null) : await readBody(req, 64_000);
      if (raw === null) return text('too large', 413);
      const b = JSON.parse(raw) as Record<string, unknown>;
      many = Array.isArray(b.many);
      const each = many ? (b.many as Record<string, unknown>[]) : [b];
      if (!each.length || each.length > 50) throw 0;
      const live = await liveTable(env);
      asks = each.map((one) => {
        const m = matchRules(one);
        return { ...m, rules: { ...m.rules, live }, key: JSON.stringify(one) + live };
      });
    } catch {
      return text('bad request', 400);
    }
    try {
      const out = [];
      for (const a of asks) {
        let m = matchMemo.get(a.key);
        if (!m) {
          m = await match(env.ASSETS, url.origin, a.rules, a.page >= 0 ? 120 : 80, a.page);
          if (matchMemo.size >= 2000) matchMemo.delete(matchMemo.keys().next().value!);
          matchMemo.set(a.key, m);
        }
        out.push(m);
      }
      const res = Response.json(many ? { many: out } : out[0], { headers: { 'cache-control': edge ? 'public, max-age=86400' : 'no-store' } });
      if (edge) ctx.waitUntil(caches.default.put(edge, res.clone()));
      return res;
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502 });
    }
  }

  // The whole book for the Printer: every Credit for sale (OpenSea, CreditStrategy, FWA), cheapest listing each, as
  // [id, price in wei, source]. Rebuilt every 5 minutes by the cron (reading it cold takes a minute or more), so
  // this is one storage read; buying re-prices each Credit anyway.
  // Kept 30 s in the colo cache, so a data center pulls the ~2 MB book from the object twice a minute at most, however
  // many pages ask; only a request that has to pull it counts against the rate limit.
  if (url.pathname === '/market.json') {
    if (!sameSite(req)) return text('forbidden', 403);
    const from = env.DEV_MARKET_FROM ?? (isDev(url) && !(env.MARKET && (await book(env).state()).rows) ? 'https://creditunion.fun' : '');
    if (from && isDev(url)) {
      const r = await fetch(`${from}/market.json`, { headers: { referer: `${from}/balance` } });
      return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json' } });
    }
    const key = new Request(`${url.origin}/market.json/v2`);
    const hit = await caches.default.match(key);
    if (hit) return hit;
    if (await limited(env.RL_MISC, req, 20)) return text('slow down', 429);
    try {
      if (!env.MARKET) return Response.json({ at: Date.now(), items: [] });
      const b = book(env);
      if (!(await b.state()).rows) {
        // Not filled yet (just deployed): fill it in the background, and serve the last book kept in storage meanwhile.
        ctx.waitUntil(keepMarket(env, ctx).catch((e) => console.error('[market] fill failed', safeError(e))));
        const kept = env.PLANS ? await env.PLANS.get('market', { cacheTtl: 60 }) : null;
        if (kept) return new Response(kept, { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=30' } });
      }
      const body = await b.snapshot();
      const res = new Response(body, { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=30' } });
      ctx.waitUntil(caches.default.put(key, res.clone()));
      return res;
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502 });
    }
  }

  // /balance's cut of the book: the cheapest Credits per rating point by the live ratings, ranked as /balance ranks
  // them, and only as many as a buy there can reach (it picks from the cheapest 400; this keeps 800, so the ones it
  // skips, yours and any already in a batch, never leave it short). Some 15 KB instead of the ~2 MB book, cut from the
  // same book every time it's served, and kept as long at the edge.
  if (url.pathname === '/market-top.json') {
    if (!sameSite(req)) return text('forbidden', 403);
    const key = new Request(`${url.origin}/market-top.json/v2`);
    const hit = await caches.default.match(key);
    if (hit) return hit;
    try {
      const whole = await caches.default.match(new Request(`${url.origin}/market.json/v2`));
      let body = whole ? await whole.text() : null;
      if (!body && env.MARKET) {
        const b = book(env);
        body = (await b.state()).rows ? await b.snapshot() : env.PLANS ? await env.PLANS.get('market', { cacheTtl: 60 }) : null;
      }
      if (!body) return Response.json({ error: 'no book yet' }, { status: 503 });
      const { at, items } = JSON.parse(body) as { at?: number; items?: string[][] };
      const tenths = await loadScores(env.ASSETS, url.origin, true);
      const top = (items ?? [])
        .map((x) => ({ x, t: tenths[Number(x[0]) - 1] ?? 0 }))
        .filter((r) => r.t > 0)
        .sort((a, b) => Number((BigInt(a.x[1]) * 1000n) / BigInt(a.t)) - Number((BigInt(b.x[1]) * 1000n) / BigInt(b.t)))
        .slice(0, 800)
        .map((r) => r.x);
      const res = new Response(JSON.stringify({ at, items: top }), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=30' } });
      ctx.waitUntil(caches.default.put(key, res.clone()));
      return res;
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502 });
    }
  }

  // A Picture union's market, cut for its page (slice.ts): the listings that could draw the Colors in ?pal= (bit c for
  // Colors c), each with its print. Built from the market book as /market.json is, and kept as long at the edge
  // (30 s), so a listing that sells leaves it as soon as it leaves /market.json.
  if (url.pathname === '/market/picture') {
    if (req.method !== 'GET' || !sameSite(req)) return text('forbidden', 403);
    const pal = Number(url.searchParams.get('pal'));
    if (!Number.isInteger(pal) || pal < 2 || pal > 0xfffe || pal & 1) return text('bad request', 400);
    const key = new Request(`${url.origin}/market/picture-cache/v3/${pal}`);
    const hit = await caches.default.match(key);
    if (hit) return gzipped(req, url, await hit.arrayBuffer(), 'public, max-age=30');
    if (await limited(env.RL_MISC, req, 5)) return text('slow down', 429);
    if (!env.MARKET) return text('no market book here', 503);
    try {
      const [bk, traits, wall] = await Promise.all([marketBook(env, url, ctx), load(env.ASSETS, url.origin), wallOf(env.ASSETS, url.origin)]);
      const body = await gzip(rowsOf(pictureRows(bk.rows, traits, pal), wall, traits));
      ctx.waitUntil(caches.default.put(key, new Response(body, { headers: { 'cache-control': 'public, max-age=30' } })));
      return gzipped(req, url, body, 'public, max-age=30');
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502, headers: { 'cache-control': 'no-store' } });
    }
  }
  // Some Credits' prints and traits (slice.ts), for a Picture union's page: the viewer's own. The edition never changes,
  // so an answer is kept for good at the edge, and by the browser under the edition's version (?v=).
  if (url.pathname === '/edition/rows') {
    if (req.method !== 'GET' || !sameSite(req)) return text('forbidden', 403);
    const ids = [...new Set((url.searchParams.get('ids') ?? '').split(',').map(Number))].sort((a, b) => a - b);
    if (!ids.length || ids.length > 500 || ids.some((id) => !inSupply(id))) return text('bad request', 400);
    const keep = url.searchParams.has('v') ? 'public, max-age=31536000, immutable' : 'public, max-age=300';
    const key = new Request(`${url.origin}/edition/rows-cache/v1/${ids.join('.')}`);
    const hit = await caches.default.match(key);
    if (hit) return gzipped(req, url, await hit.arrayBuffer(), keep);
    if (await limited(env.RL_MISC, req)) return text('slow down', 429);
    try {
      const [traits, wall] = await Promise.all([load(env.ASSETS, url.origin), wallOf(env.ASSETS, url.origin)]);
      const body = await gzip(rowsOf(ids.map((id) => ({ id, gwei: 0 })), wall, traits));
      ctx.waitUntil(caches.default.put(key, new Response(body, { headers: { 'cache-control': 'public, max-age=31536000, immutable' } })));
      return gzipped(req, url, body, keep);
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502, headers: { 'cache-control': 'no-store' } });
    }
  }

  // A Picture union's picture (64 × 80 RGBA, base64, and the Detail it was matched with): the page it was made on keeps it here, so every visitor's union
  // page can recommend the Credit that draws each open slot best. Only the union's creator saves it, signed; they can
  // change it until anyone else joins, then it stands.
  // /market/moved: a transaction of ours that moved Credits (a buy or a deposit). Its receipt says which Credits left
  // whom; the market book drops those listings now instead of at its next read of the chain.
  if (url.pathname === '/market/moved') {
    if (req.method !== 'POST' || !sameSite(req)) return text('forbidden', 403);
    if (await limited(env.RL_MISC, req, 5)) return text('slow down', 429);
    const tx = String(((await req.json().catch(() => ({}))) as { tx?: unknown }).tx ?? '');
    if (!/^0x[0-9a-fA-F]{64}$/.test(tx) || !env.MARKET) return text('bad request', 400);
    try {
      const r = await client(env).getTransactionReceipt({ hash: tx as `0x${string}` });
      const moves = r.logs
        .filter((l) => l.address.toLowerCase() === env.CREDITS.toLowerCase() && l.topics[0] === '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef' && l.topics.length === 4)
        .map((l) => ({ id: String(BigInt(l.topics[3]!)), from: `0x${l.topics[1]!.slice(26)}`.toLowerCase() }));
      await book(env).moved(moves);
      return Response.json({ moved: moves.length });
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502 });
    }
  }

  // Card data for a page of unions in one request, not one per card: ?p= unions' saved pictures (as /pictures/<union>
  // answers, less the 20 KB of pixels a card never draws from) and ?k= <union>.<ids key> layout unions' /placed answers
  // where the edge already holds them (the page reads the rest from /placed). At most 100 of each; kept a minute.
  if (url.pathname === '/pictures/cards') {
    if (req.method !== 'GET' || !sameSite(req)) return text('forbidden', 403);
    const list = (k: string) => [...new Set((url.searchParams.get(k) ?? '').toLowerCase().split(',').filter(Boolean))].sort();
    const pics = list('p'), keyed = list('k');
    if (pics.length > 100 || keyed.length > 100 || pics.some((a) => !/^0x[0-9a-f]{40}$/.test(a)) || keyed.some((x) => !/^0x[0-9a-f]{40}\.[0-9a-z]{1,8}-\d{1,2}$/.test(x)))
      return text('bad request', 400);
    const key = new Request(`${url.origin}/pictures/cards-cache/v1?p=${pics.join(',')}&k=${keyed.join(',')}`);
    const hit = await caches.default.match(key);
    if (hit) return hit;
    if (await limited(env.RL_MISC, req, 1 + Math.ceil(pics.length / 20))) return text('slow down', 429);
    const pictures: Record<string, unknown> = {}, placed: Record<string, unknown> = {};
    await Promise.all([
      // Each picture through its own route (its edge copy, else KV and its Credits' ink), ten at a time.
      (async () => {
        for (let i = 0; i < pics.length; i += 10)
          await Promise.all(
            pics.slice(i, i + 10).map(async (a) => {
              const one = new URL(`/pictures/${a}`, url.origin);
              const r = await handle(new Request(one), env, ctx, one).catch(() => null);
              const d = r?.ok ? ((await r.json().catch(() => undefined)) as { px?: unknown } | null | undefined) : undefined;
              if (d === undefined) return; // unread: the page asks for it alone
              if (d) delete d.px;
              pictures[a] = d;
            }),
          );
      })(),
      // The edge's copy of each /placed answer (its key there: /placed-cache/v2/<union>/<ids key>); no chain read here.
      ...keyed.map(async (x) => {
        const [a, v] = x.split('.');
        const got = await caches.default.match(new Request(`${url.origin}/placed-cache/v2/${a}/${v}`));
        if (got) placed[a] = await got.json().catch(() => undefined);
      }),
    ]);
    const res = Response.json({ pictures, placed }, { headers: { 'cache-control': 'public, max-age=60' } });
    ctx.waitUntil(caches.default.put(key, res.clone()));
    return res;
  }

  // /placed/<union>: a layout union's Credits in deposit order, the value it recorded for each (Batch.keyOf: which
  // painted slots it takes) and each one's ink, so a card or page places and draws them from one answer instead of a
  // chain read per Credit. A deposited Credit's value never changes; the answer is kept at the edge per set of ids.
  // A union's own list of Credits, ascending: { ids }. It never changes, so it's kept for good.
  const allowPath = url.pathname.match(/^\/allowlist\/(0x[0-9a-fA-F]{40})$/);
  if (allowPath) {
    if (req.method !== 'GET' || !sameSite(req)) return text('forbidden', 403);
    const batch = allowPath[1].toLowerCase() as Address;
    const key = new Request(`${url.origin}/allowlist/${batch}`);
    const hit = await caches.default.match(key);
    if (hit) return hit;
    if (await limited(env.RL_MISC, req)) return text('slow down', 429);
    if (!(await isBatch(env, url, batch))) return text('not a batch', 404);
    const ids = await allowlistOf(env, batch);
    if (!ids) return Response.json({ error: 'The list can’t be read right now.' }, { status: 502, headers: { 'cache-control': 'no-store' } });
    const res = Response.json({ ids }, { headers: { 'cache-control': 'public, max-age=31536000, immutable' } });
    ctx.waitUntil(caches.default.put(key, res.clone()));
    return res;
  }

  const placedPath = url.pathname.match(/^\/placed\/(0x[0-9a-fA-F]{40})$/);
  if (placedPath) {
    if (req.method !== 'GET' || !sameSite(req)) return text('forbidden', 403);
    const batch = placedPath[1] as Address;
    const edgeFor = (k: string) => new Request(`${url.origin}/placed-cache/v2/${batch.toLowerCase()}/${k}`);
    // ?v= names the ids the page has (idsKey): when the edge has that answer, no chain read at all.
    const v = url.searchParams.get('v');
    if (v && /^[0-9a-z]{1,8}-\d{1,2}$/.test(v)) {
      const hit = await caches.default.match(edgeFor(v));
      if (hit) return hit;
    }
    if (await limited(env.RL_MISC, req)) return text('slow down', 429);
    // Only the factory's own unions: any other contract could answer slots() with thousands of ids and turn one
    // request into thousands of paid reads.
    if (!(await isBatch(env, url, batch))) return text('not a batch', 404);
    try {
      const c = client(env);
      const [ids] = (await c.readContract({ address: batch, abi: batchAbi, functionName: 'slots' })) as readonly [readonly bigint[], readonly Address[]];
      if (ids.length > 80) return text('not a batch', 404); // a union holds 80 at most
      const now = idsKey(ids);
      // The browser keeps an answer for good only under the URL that names its ids.
      const asked = v === now;
      const hit = await caches.default.match(edgeFor(now));
      if (hit) return asked ? hit : new Response(hit.body, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
      const keyCalls = ids.map((id) => ({ address: batch, abi: batchAbi, functionName: 'keyOf', args: [id] }) as const);
      const [keys, rated] = await Promise.all([
        hasMulticall(env)
          ? c.multicall({ contracts: keyCalls, allowFailure: false, multicallAddress: MULTICALL3 })
          : Promise.all(keyCalls.map((x) => c.readContract(x))),
        ids.length ? ratings({ assets: env.ASSETS, origin: url.origin, rpcs: rpcList(env), kv: env.PLANS, credits: env.CREDITS, ids: [...ids] }).catch(() => null) : null,
      ]);
      const inks: Record<string, [string, number, number]> = {};
      for (const [id, v] of Object.entries((rated?.ratings ?? {}) as Record<string, { seed?: string; paidAt?: number; score?: number }>)) if (v?.seed) inks[id] = [v.seed, v.paidAt ?? 0, v.score ?? 0];
      const body = JSON.stringify({ ids: ids.map(String), keys: (keys as unknown[]).map(Number), inks });
      // Without every ink (a busy RPC), kept only a minute, so the next read fills them in.
      const whole = ids.every((id) => inks[id.toString()]);
      const keep = whole ? 'public, max-age=31536000, immutable' : 'public, max-age=60';
      ctx.waitUntil(caches.default.put(edgeFor(now), new Response(body, { headers: { 'content-type': 'application/json', 'cache-control': keep } })));
      return new Response(body, { headers: { 'content-type': 'application/json', 'cache-control': asked ? keep : 'no-store' } });
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502, headers: { 'cache-control': 'no-store' } });
    }
  }

  const picPath = url.pathname.match(/^\/pictures\/(0x[0-9a-fA-F]{40})$/);
  if (picPath) {
    if (!env.PLANS) return text('pictures are off here', 501);
    const batch = picPath[1].toLowerCase() as Address;
    const key = `picture:${batch}`;
    if (req.method === 'GET') {
      // With the ink of its planned Credits (seed, paid at, score), so a page draws the picture from this one
      // answer. A picture never changes once saved, so the whole answer is kept at the edge.
      const edge = new Request(`${url.origin}/pictures-inked/${batch}`);
      const hit = await caches.default.match(edge);
      if (hit) return hit;
      const stored = await env.PLANS.get(key);
      // No picture: an empty answer rather than a 404, which browsers log as an error for every plain union on a page.
      if (!stored) return Response.json(null, { headers: { 'cache-control': 'public, max-age=30' } });
      let body = stored, whole = false;
      try {
        const d = JSON.parse(stored) as { ids?: (number | null)[] };
        const ids = [...new Set((d.ids ?? []).filter((x): x is number => typeof x === 'number' && inSupply(x)))].map(BigInt);
        if (ids.length) {
          const r = await ratings({ assets: env.ASSETS, origin: url.origin, rpcs: rpcList(env), kv: env.PLANS, credits: env.CREDITS, ids });
          const inks: Record<string, [string, number, number]> = {};
          for (const [id, v] of Object.entries(r.ratings as Record<string, { seed?: string; paidAt?: number; score?: number }>)) if (v?.seed) inks[id] = [v.seed, v.paidAt ?? 0, v.score ?? 0];
          body = JSON.stringify({ ...d, inks });
          whole = ids.every((id) => inks[id.toString()]);
        }
      } catch {
        // no ink: the page reads it itself, as before
      }
      const res = new Response(body, { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=300' } });
      // Missing any ink (a busy RPC): kept a minute, so a later read fills them in.
      if (body !== stored) ctx.waitUntil(caches.default.put(edge, new Response(body, { headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${whole ? 86400 : 60}` } })));
      return res;
    }
    if (req.method !== 'POST') return text('bad request', 400);
    if (!sameSite(req)) return text('forbidden', 403);
    if (await limited(env.RL_MISC, req, 5)) return text('slow down', 429);
    const raw = await readBody(req, 40_000);
    // The picture as kept (shared/picture-save.ts: the pixels and Detail, the Credit picked for each slot for list
    // cards, the format it was matched in), and its creator's signature over it.
    let record: string | null = null, sig = '';
    try {
      const b = JSON.parse(raw ?? '') as Record<string, unknown>;
      record = pictureRecord(b);
      sig = String(b.sig ?? '');
    } catch {}
    if (!record) return text('bad picture', 400);
    if (!/^0x(?:[0-9a-fA-F]{2}){1,4096}$/.test(sig)) return text('the union’s creator signs its picture', 403);
    if (!(await isBatch(env, url, batch))) return text('not a batch', 404);
    const c = client(env);
    const s = (await c.readContract({ address: batch, abi: batchAbi, functionName: 'summary' })) as unknown as { state: number; creator: Address; filter: { layout0: bigint; layout1: bigint; layoutTrait: number } };
    // Only a sheet painted by Colors can use one.
    const f = s.filter;
    if ((!f.layout0 && !f.layout1) || Number(f.layoutTrait) !== 0) return text('not a painted union', 400);
    // Only its creator saves it: signed for this union, on this chain, for exactly this picture. A smart wallet's
    // signature is checked by the wallet itself (ERC-1271).
    const message = pictureMessage(batch, Number(env.CHAIN_ID), record);
    if (!(await c.verifyMessage({ address: s.creator, message, signature: sig as Hex, mode: 'eoa' }).catch(() => false))) return text('the union’s creator signs its picture', 403);
    // A saved picture can change until anyone but its creator joins, then stands: they joined for it. Pictures saved
    // before signing was asked for stand the same way.
    if (await env.PLANS.get(key)) {
      const [, depositors] = (await c.readContract({ address: batch, abi: batchAbi, functionName: 'slots' })) as readonly [readonly bigint[], readonly Address[]];
      if (Number(s.state) !== 0 || depositors.some((d) => d.toLowerCase() !== s.creator.toLowerCase())) return text('already has a picture', 409);
    }
    await env.PLANS.put(key, record);
    // This data center's inked copy was of the old one.
    ctx.waitUntil(caches.default.delete(new Request(`${url.origin}/pictures-inked/${batch}`)));
    return new Response(null, { status: 201 });
  }

  // A Picture union's buy locks (locks.ts): GET the Colors being bought. POST { op: 'acquire', id, account, colours }
  // locks them for 30 s to confirm in the wallet; { op: 'hold', id, tx } keeps them 2 minutes more (never past
  // locks.ts' CAP from the click) once tx is seen to be that account's buy or deposit into this union (lockTx: 202
  // while the network hasn't shown it yet, ask again); { op: 'release', id } frees them.
  const lockPath = url.pathname.match(/^\/locks\/(0x[0-9a-fA-F]{40})$/);
  if (lockPath) {
    if (!env.LOCKS) return text('locks are off here', 501);
    if ((req.method !== 'GET' && req.method !== 'POST') || !sameSite(req)) return text('forbidden', 403);
    if (await limited(env.RL_MISC, req)) return text('slow down', 429);
    const batch = lockPath[1].toLowerCase() as Address;
    if (!(await isBatch(env, url, batch))) return text('not a batch', 404);
    const stub = env.LOCKS.get(env.LOCKS.idFromName(batch));
    if (req.method === 'GET') return Response.json({ held: await stub.held() }, { headers: { 'cache-control': 'no-store' } });
    let b: { op?: unknown; id?: unknown; colours?: unknown; account?: unknown; tx?: unknown };
    try {
      b = JSON.parse((await readBody(req, 2_000)) ?? '');
    } catch {
      return text('bad request', 400);
    }
    const id = String(b.id ?? '');
    if (!/^[A-Za-z0-9]{16,64}$/.test(id)) return text('bad request', 400);
    if (b.op === 'release') return (await stub.release(id), new Response(null, { status: 204 }));
    if (b.op === 'hold') {
      const tx = String(b.tx ?? '').toLowerCase();
      if (!/^0x[0-9a-f]{64}$/.test(tx)) return text('bad request', 400);
      const lock = await stub.lockOf(id);
      if (!lock) return text('no such lock', 410);
      if (lock.tx !== tx) {
        // Up to two RPC calls, counted as /rpc counts them.
        if (await limited(env.RL_RPC, req, 2)) return text('slow down', 429);
        const seen = await lockTx(env, batch, lock.account, tx as Hex);
        if (seen === 'unseen') return new Response(null, { status: 202 });
        if (seen === 'bad') return text('not a buy or deposit into this union from that wallet', 403);
      }
      const held = await stub.hold(id, tx, 120_000);
      return held === 'held' ? new Response(null, { status: 204 }) : held === 'taken' ? text('that transaction holds another lock', 409) : text('no such lock', 410);
    }
    const colours = Array.isArray(b.colours) ? b.colours.map(Number) : [];
    const account = String(b.account ?? '').toLowerCase();
    if (b.op !== 'acquire' || !/^0x[0-9a-f]{40}$/.test(account) || !colours.length || colours.length > 15 || colours.some((c) => !Number.isInteger(c) || c < 1 || c > 15)) return text('bad request', 400);
    const got = await stub.acquire(id, account, ipKey(req.headers.get('cf-connecting-ip') ?? 'anon'), [...new Set(colours)], 30_000);
    // Out of lock time without transactions: no lock (the page buys without one).
    if ('spent' in got) return text('slow down', 429);
    return Response.json(got, { headers: { 'cache-control': 'no-store' } });
  }

  // Official ratings for up to 200 Credits, computed from the frozen edition (see shared/credits.ts). `scores: true`
  // returns just each score, for totals (the list's Top rated sort).
  // GET ?ids=1,2,3 the same, kept at the edge and by the browser (a Credit's rating never changes); with &scores, as
  // `scores: true`; with &inks, each one's seed, payment second and score: all a drawing of it takes.
  if (url.pathname === '/ratings') {
    const get = req.method === 'GET';
    if ((!get && req.method !== 'POST') || !sameSite(req)) return text('forbidden', 403);
    let ids: bigint[], form: 'full' | 'scores' | 'inks' = 'full';
    try {
      let list: unknown[] = [];
      if (get) {
        list = (url.searchParams.get('ids') ?? '').split(',');
        form = url.searchParams.has('inks') ? 'inks' : url.searchParams.has('scores') ? 'scores' : 'full';
      } else {
        const raw = await readBody(req, 16_000);
        if (raw === null) return text('too large', 413);
        const body = JSON.parse(raw) as { ids?: unknown; scores?: unknown };
        if (body.scores === true) form = 'scores';
        if (Array.isArray(body.ids)) list = body.ids;
      }
      if (list.length === 0 || list.length > (form === 'inks' ? 500 : 200)) throw 0; // inks are read, not worked out
      ids = list.map((x) => {
        if (!/^\d{1,6}$/.test(String(x)) || !inSupply(Number(x))) throw 0;
        return BigInt(String(x));
      });
    } catch {
      return text('bad request', 400);
    }
    // Keyed by the edition files the app names (?v=) too: a deploy with new ones starts afresh.
    const v = (url.searchParams.get('v') ?? '').slice(0, 200).replace(/[^0-9a-f.]/g, '');
    const edge = get ? new Request(`${url.origin}/ratings-cache/v1/${form}/${v}/${[...new Set(ids.map(Number))].sort((a, b) => a - b).join('.')}`) : null;
    const hit = edge && (await caches.default.match(edge));
    if (hit) return hit;
    if (await limited(env.RL_MISC, req)) return text('slow down', 429);
    try {
      const ask = { assets: env.ASSETS, origin: url.origin, rpcs: rpcList(env), kv: env.PLANS, credits: env.CREDITS, ids };
      const out = form === 'inks' ? await inks(ask) : await ratings(ask).then((r) => (form === 'scores' ? { n: r.n, version: r.version, scores: Object.fromEntries(Object.entries(r.ratings).map(([id, v]) => [id, v.score])) } : r));
      // Every Credit asked about answered (a busy RPC can leave some unread): kept a day, else not at all.
      const got = 'inks' in out ? out.inks : 'scores' in out ? out.scores : out.ratings;
      const whole = !!edge && Object.keys(got).length === new Set(ids.map(String)).size;
      const res = Response.json(out, { headers: { 'cache-control': whole ? 'public, max-age=86400' : 'no-store' } });
      if (whole) ctx.waitUntil(caches.default.put(edge!, res.clone()));
      return res;
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502 });
    }
  }

  // Live OpenSea listings that fit a party, cheapest first: what the Buy tab shows before anyone asks for a price.
  if (url.pathname === '/opensea/listings') {
    if (!env.OPENSEA_API_KEY && !offOpenSea(env) && !devFake(env, url)) return text('OpenSea is not configured', 501);
    if (!sameSite(req)) return text('forbidden', 403);
    if (await limited(env.RL_MISC, req)) return text('slow down', 429);
    const batch = (url.searchParams.get('batch') ?? '').toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(batch)) return text('bad request', 400);
    if (!(await isBatch(env, url, batch as Address))) return text('not a batch', 404);
    // No OpenSea key and nothing elsewhere: the client shows its edition preview.
    if (!env.OPENSEA_API_KEY && !devFake(env, url) && !(await extras(env, url, ctx)).extra.length) return text('OpenSea is not configured', 501);
    try {
      // Without a Sweeper (testnets) the party can't take mainnet Credits, so this is a live preview: real
      // mainnet listings and prices, checked against the party's rules via the frozen edition.
      const live = hasSweeper(env);
      const listings = live ? await fitting(env, url, ctx, batch as Address) : await previewFitting(env, url, ctx, batch as Address);
      // A preview's listings carry their packed edition traits, so the Buy tab can book them against the sheet's
      // slots without reading edition-traits.bin (478 KB) itself.
      const table = live ? null : await load(env.ASSETS, url.origin).catch(() => null);
      const more = (await shopExtras(env, url, ctx)).extra;
      return Response.json(
        { listings: listings.map((l) => ({ id: l.id, price: l.price, source: l.source, url: listingUrl(env, live, l), ...(table ? { traits: table[Number(l.id) - 1] ?? 0 } : {}) })), preview: !live, sources: sourcesOf(env, more) },
        { headers: { 'cache-control': 'no-store' } },
      );
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502, headers: { 'cache-control': 'no-store' } });
    }
  }

  if (url.pathname === '/opensea/quote') {
    if (!hasSweeper(env) || (!env.OPENSEA_API_KEY && !offOpenSea(env))) return text('OpenSea is not configured', 501);
    if (!sameSite(req)) return text('forbidden', 403);
    if (await limited(env.RL_QUOTE, req)) return text('slow down', 429);
    const batch = (url.searchParams.get('batch') ?? '').toLowerCase();
    // Either the `n` cheapest, or exactly the listings the buyer picked (`ids`, comma separated).
    const idsParam = url.searchParams.get('ids');
    const ids = idsParam ? idsParam.split(',') : null;
    const n = ids ? ids.length : Number(url.searchParams.get('n'));
    if (!/^0x[0-9a-f]{40}$/.test(batch) || !Number.isInteger(n) || n < 1 || n > 40) return text('bad request', 400);
    if (ids && ids.some((x) => !/^\d{1,7}$/.test(x))) return text('bad request', 400);
    if (!(await isBatch(env, url, batch as Address))) return text('not a batch', 404);
    try {
      let listings = await fitting(env, url, ctx, batch as Address, true);
      if (ids) {
        const want = new Set(ids);
        listings = listings.filter((l) => want.has(l.id));
      }
      listings = listings.slice(0, n);
      return Response.json(await quoteListings(env, url, listings, await sweeperFor(env, batch as Address)), { headers: { 'cache-control': 'no-store' } });
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502, headers: { 'cache-control': 'no-store' } });
    }
  }

  // When each page of an overprinted Statement was made and burned (its Timeline view). What has happened doesn't
  // change, so an answer is kept a day at the edge.
  if (url.pathname === '/statements/lives.json') {
    if (req.method !== 'GET' || !sameSite(req)) return text('forbidden', 403);
    const ids = (url.searchParams.get('ids') ?? '').split(',');
    if (ids.length > 128 || ids.some((x) => !/^\d{1,7}$/.test(x))) return text('bad request', 400); // a Statement has 80 pages
    const key = new Request(`${url.origin}/statements/lives-cache/v1/${ids.join('.')}`);
    const hit = await caches.default.match(key);
    if (hit) return hit;
    if (await limited(env.RL_MISC, req)) return text('slow down', 429);
    try {
      const statements = await statementsOf(env);
      if (!statements) return Response.json({ items: [] });
      const items = await livesOf(client(env) as never, rpcList(env), statements, ids.map(BigInt));
      const res = Response.json({ items }, { headers: { 'cache-control': 'public, max-age=86400' } });
      ctx.waitUntil(caches.default.put(key, res.clone()));
      return res;
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502, headers: { 'cache-control': 'no-store' } });
    }
  }

  // The overprinted Statements still standing, most pages first, for Market → Statements to show when none of them
  // are for sale. Kept ten minutes at the edge.
  // The Statements a wallet holds, with each one's rating in whole points: the Yours panel on /balance redeems them.
  const ownedM = url.pathname.match(/^\/statements\/owned\/(0x[0-9a-fA-F]{40})\.json$/);
  if (ownedM) {
    if (!sameSite(req)) return text('forbidden', 403);
    if (await limited(env.RL_MISC, req)) return text('slow down', 429);
    try {
      const statements = addrOrNull(env.STATEMENTS) ?? (await statementsOf(env));
      if (!statements) return Response.json({ items: [] });
      const abi = parseAbi(['function supply() view returns (uint256)', 'function ownerOf(uint256) view returns (address)', 'function creditScoreOf(uint256) view returns (uint256)']);
      const c = client(env);
      const n = Number(await c.readContract({ address: statements, abi, functionName: 'supply' }));
      const ids = Array.from({ length: n }, (_, i) => BigInt(i + 1));
      const own = await c.multicall({ contracts: ids.map((id) => ({ address: statements, abi, functionName: 'ownerOf', args: [id] }) as const), allowFailure: true, multicallAddress: MULTICALL3, batchSize: 1024 });
      const who = ownedM[1].toLowerCase();
      const mine = ids.filter((_, i) => own[i].status === 'success' && String(own[i].result).toLowerCase() === who);
      const sc = mine.length ? await c.multicall({ contracts: mine.map((id) => ({ address: statements, abi, functionName: 'creditScoreOf', args: [id] }) as const), allowFailure: true, multicallAddress: MULTICALL3 }) : [];
      const items = mine.map((id, i) => ({ id: String(id), rating: sc[i]?.status === 'success' ? Math.floor(Number(sc[i].result) / 10_000) : 0 }));
      return Response.json({ items }, { headers: { 'cache-control': 'no-store' } });
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502 });
    }
  }
  if (url.pathname === '/statements/overprints.json') {
    if (req.method !== 'GET') return text('method not allowed', 405);
    const key = new Request(`${url.origin}/statements/overprints-cache/v2`);
    const hit = await caches.default.match(key);
    if (hit) return hit;
    if (await limited(env.RL_MISC, req)) return text('slow down', 429);
    try {
      const statements = await statementsOf(env);
      const body = statements ? await overprintsOf(client(env) as never, statements) : { items: [], total: 0 };
      const res = Response.json(body, { headers: { 'cache-control': 'public, max-age=600' } });
      ctx.waitUntil(caches.default.put(key, res.clone()));
      return res;
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502, headers: { 'cache-control': 'no-store' } });
    }
  }
  // Statements → All: every Statement still standing, newest first. Kept ten minutes at the edge.
  if (url.pathname === '/statements/all.json') {
    if (req.method !== 'GET') return text('method not allowed', 405);
    const key = new Request(`${url.origin}/statements/all-cache/v1`);
    const hit = await caches.default.match(key);
    if (hit) return hit;
    if (await limited(env.RL_MISC, req)) return text('slow down', 429);
    try {
      const statements = await statementsOf(env);
      const body = statements ? await standingOf(client(env) as never, statements, balanceConfig(env)?.token ?? null) : { items: [], total: 0 };
      const res = Response.json(body, { headers: { 'cache-control': 'public, max-age=600' } });
      ctx.waitUntil(caches.default.put(key, res.clone()));
      return res;
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502, headers: { 'cache-control': 'no-store' } });
    }
  }
  // Market → Statements: every Statement listed on OpenSea with its rating and format, kept a minute at the edge.
  // ETH in USD (Coinbase spot), read here and kept five minutes, so the page prices in dollars without a
  // third-party call of its own (the site's CSP allows none).
  if (url.pathname === '/market/eth-usd.json') {
    if (!sameSite(req)) return text('forbidden', 403);
    const key = new Request(`${url.origin}/market/eth-usd.json`);
    const hit = await caches.default.match(key);
    if (hit) return hit;
    try {
      const usd = await ethUsd(env);
      const res = Response.json({ usd, at: Date.now() }, { headers: { 'cache-control': 'public, max-age=300' } });
      ctx.waitUntil(caches.default.put(key, res.clone()));
      return res;
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502, headers: { 'cache-control': 'no-store' } });
    }
  }
  // $BALANCE's price in its pool since the first trade, for the chart on /balance: the cron's record (a point a
  // minute) cut to each range, and the pool's price now.
  if (url.pathname === '/market/balance-price.json') {
    if (!sameSite(req)) return text('forbidden', 403);
    const key = new Request(`${url.origin}/market/balance-price.json/v1`);
    const hit = await caches.default.match(key);
    if (hit) return hit;
    try {
      const res = Response.json(await priceChart(env, ctx), { headers: { 'cache-control': 'public, max-age=10' } }); // the chart reads each block
      ctx.waitUntil(caches.default.put(key, res.clone()));
      return res;
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502, headers: { 'cache-control': 'no-store' } });
    }
  }
  // Where all the rating sits now, for the bar on /balance: in Statements still standing, released as BALANCE, and
  // the rest still in Credits (every Credit's rating is one BALANCE in the token's supply, so the three add up to
  // it). Kept ten minutes at the edge.
  if (url.pathname === '/market/supply.json') {
    if (!sameSite(req)) return text('forbidden', 403);
    const key = new Request(`${url.origin}/market/supply.json/v2`);
    const hit = await caches.default.match(key);
    if (hit) return hit;
    try {
      const res = Response.json(await supplyParts(env), { headers: { 'cache-control': 'public, max-age=600' } });
      ctx.waitUntil(caches.default.put(key, res.clone()));
      return res;
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502, headers: { 'cache-control': 'no-store' } });
    }
  }
  // What 1 BALANCE costs by each way in, hourly since the board went up (the cron records it), for the chart on
  // /balance.
  if (url.pathname === '/market/balance.json') {
    if (!sameSite(req)) return text('forbidden', 403);
    const key = new Request(`${url.origin}/market/balance.json`);
    const hit = await caches.default.match(key);
    if (hit) return hit;
    try {
      const res = Response.json({ points: await balanceHistory(env), at: Date.now() }, { headers: { 'cache-control': 'public, max-age=300' } });
      ctx.waitUntil(caches.default.put(key, res.clone()));
      return res;
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502 });
    }
  }
  if (url.pathname === '/market/statements.json') {
    if (!env.OPENSEA_API_KEY) return text('OpenSea is not configured', 501);
    const key = new Request(`${url.origin}/market/statements.json`);
    const hit = await caches.default.match(key);
    if (hit) return hit;
    if (await limited(env.RL_MISC, req)) return text('slow down', 429);
    try {
      const statements = await statementsOf(env);
      if (!statements) return Response.json({ items: [] });
      const items = await statementsForSale(env.OPENSEA_API_KEY, statements, client(env) as never);
      const res = Response.json({ items, at: Date.now() }, { headers: { 'cache-control': 'public, max-age=60' } });
      ctx.waitUntil(caches.default.put(key, res.clone()));
      return res;
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502 });
    }
  }
  // Bars listed on OpenSea, cheapest first, each with the $BALANCE inside it (the swap box's ETH to a Bar), and how
  // many Bars are live.
  if (url.pathname === '/market/bars.json') {
    const cfg = barsConfig(env);
    if (!cfg) return Response.json({ items: [], live: 0 });
    const key = new Request(`${url.origin}/market/bars.json`);
    const hit = await caches.default.match(key);
    if (hit) return hit;
    if (await limited(env.RL_MISC, req)) return text('slow down', 429);
    try {
      // How many Bars are live (minted, not melted) whether or not OpenSea is set up; the listings need it.
      const holds = await barHoldings(client(env) as never, cfg.edition, BigInt(cfg.fromBlock));
      // The $BALANCE inside every live Bar (wei): its own part of the side panel's supply bar.
      const held = [...holds.values()].reduce((a, b) => a + b, 0n).toString();
      let items: Awaited<ReturnType<typeof barsForSale>> = [];
      if (env.OPENSEA_API_KEY && env.BARS_SLUG) {
        // OpenSea failing leaves the count (the side panel's Bars row) and no `items` (/bars says the error). Not cached.
        try {
          items = await barsForSale(env.OPENSEA_API_KEY, env.BARS_SLUG, cfg.edition, holds);
        } catch (e) {
          return Response.json({ live: holds.size, held, error: safeError(e) });
        }
      }
      const res = Response.json({ items, live: holds.size, held, at: Date.now() }, { headers: { 'cache-control': 'public, max-age=60' } });
      ctx.waitUntil(caches.default.put(key, res.clone()));
      return res;
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502 });
    }
  }
  // The Bars a wallet holds and the $BALANCE in each (the swap box's Bar to $BALANCE or ETH). Not cached: it changes
  // with every melt.
  const ownedBars = url.pathname.match(/^\/market\/bars\/owned\/(0x[0-9a-fA-F]{40})\.json$/);
  if (ownedBars) {
    const cfg = barsConfig(env);
    if (!cfg) return Response.json({ items: [] });
    if (await limited(env.RL_MISC, req)) return text('slow down', 429);
    try {
      return Response.json({ items: await barsOwned(client(env) as never, cfg.edition, BigInt(cfg.fromBlock), ownedBars[1] as Address) }, { headers: { 'cache-control': 'no-store' } });
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502 });
    }
  }
  // Buying listed Bars: to the buyer's wallet (Seaport, as Statements are bought), or, with `router`, filled for the
  // router so it melts them in the same call (the orders come back for the page to hand to it).
  if (url.pathname === '/market/bars/buy-many') {
    if (req.method !== 'POST' || !sameSite(req)) return text('forbidden', 403);
    const cfg = barsConfig(env);
    if (!cfg || !env.OPENSEA_API_KEY) return text('Bars are not configured', 501);
    if (await limited(env.RL_QUOTE, req)) return text('slow down', 429);
    try {
      const b = JSON.parse((await readBody(req, 8_000)) ?? '') as { listings?: { hash?: unknown; protocol?: unknown }[]; buyer?: unknown; melt?: unknown };
      const buyer = /^0x[0-9a-fA-F]{40}$/.test(String(b.buyer ?? '')) ? (String(b.buyer) as Address) : null;
      const picks = (Array.isArray(b.listings) ? b.listings : []).map((l) => ({ hash: String(l.hash ?? ''), protocol: String(l.protocol ?? '') }));
      if (!buyer || !picks.length || picks.length > MAX_STATEMENTS || picks.some((p) => !/^0x[0-9a-fA-F]{64}$/.test(p.hash) || !/^0x[0-9a-fA-F]{40}$/.test(p.protocol))) return text('bad request', 400);
      if (b.melt) {
        const router = cfg.router;
        if (!router) return text('Bars are not configured', 501);
        const fills = (await Promise.all(picks.map((x) => fillFor(env.OPENSEA_API_KEY!, x.hash, x.protocol, router).catch(() => null)))).filter((f): f is NonNullable<typeof f> => !!f);
        if (!fills.length) throw new Error('Those Bars just sold. Pick again.');
        return Response.json({ orders: fills.map((f) => f.order), value: fills.reduce((a, f) => a + f.value, 0n).toString() }, { headers: { 'cache-control': 'no-store' } });
      }
      return Response.json(await buyStatements(env.OPENSEA_API_KEY, picks, buyer, 'Bars'), { headers: { 'cache-control': 'no-store' } });
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502 });
    }
  }
  // Buying several Statements in one transaction (the swap box): each listing's signed order for this buyer, filled
  // together through Seaport's fulfillAvailableAdvancedOrders. One OpenSea call per listing, so it counts like a quote.
  if (url.pathname === '/market/statements/buy-many') {
    if (req.method !== 'POST' || !sameSite(req)) return text('forbidden', 403);
    if (!env.OPENSEA_API_KEY) return text('OpenSea is not configured', 501);
    if (await limited(env.RL_QUOTE, req)) return text('slow down', 429);
    try {
      const b = JSON.parse((await readBody(req, 8_000)) ?? '') as { listings?: { hash?: unknown; protocol?: unknown }[]; buyer?: unknown };
      const buyer = /^0x[0-9a-fA-F]{40}$/.test(String(b.buyer ?? '')) ? (String(b.buyer) as Address) : null;
      const picks = (Array.isArray(b.listings) ? b.listings : []).map((l) => ({ hash: String(l.hash ?? ''), protocol: String(l.protocol ?? '') }));
      if (!buyer || !picks.length || picks.length > MAX_STATEMENTS || picks.some((p) => !/^0x[0-9a-fA-F]{64}$/.test(p.hash) || !/^0x[0-9a-fA-F]{40}$/.test(p.protocol))) return text('bad request', 400);
      return Response.json(await buyStatements(env.OPENSEA_API_KEY, picks, buyer), { headers: { 'cache-control': 'no-store' } });
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502 });
    }
  }
  // Buying one Statement: OpenSea's signed order for this buyer, as a Seaport call their wallet sends. Each is an
  // OpenSea call on our key, so it counts like a quote.
  if (url.pathname === '/market/statements/buy') {
    if (req.method !== 'POST' || !sameSite(req)) return text('forbidden', 403);
    if (!env.OPENSEA_API_KEY) return text('OpenSea is not configured', 501);
    if (await limited(env.RL_QUOTE, req)) return text('slow down', 429);
    try {
      const raw = await readBody(req, 2_000);
      const b = JSON.parse(raw ?? '') as { hash?: unknown; protocol?: unknown; buyer?: unknown };
      const hash = String(b.hash ?? ''), protocol = String(b.protocol ?? ''), buyer = /^0x[0-9a-fA-F]{40}$/.test(String(b.buyer ?? '')) ? (String(b.buyer) as Address) : null;
      if (!/^0x[0-9a-fA-F]{64}$/.test(hash) || !/^0x[0-9a-fA-F]{40}$/.test(protocol) || !buyer) return text('bad request', 400);
      return Response.json(await buyStatement(env.OPENSEA_API_KEY, hash, protocol, buyer), { headers: { 'cache-control': 'no-store' } });
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502 });
    }
  }

  // Every Credit for sale, cheapest first, a chunk at a time (?trait=palette/K&c=<cursor>): OpenSea's listings page
  // by page with CreditStrategy's and FWA's merged in by price, then whatever of those is left. Shown as listed;
  // a sweep's quote re-checks each one.
  if (url.pathname === '/opensea/listed') {
    if (!env.OPENSEA_API_KEY && !offOpenSea(env)) return text('OpenSea is not configured', 501);
    if (!sameSite(req)) return text('forbidden', 403);
    const raw = url.searchParams.get('trait') ?? '';
    const tm = raw.match(/^(palette|eights|print|weight)\/([^/]{1,16})$/);
    const trait = tm ? parseTrait(tm[1], tm[2]) : null;
    if (raw && !trait) return text('bad trait', 400);
    // Or a range (/rating, /bits, /time): rules the edition answers, with OpenSea read unfiltered.
    let rules: Rules | null = null;
    const rawRules = url.searchParams.get('rules');
    if (rawRules) {
      try {
        const b = JSON.parse(rawRules) as Record<string, unknown>;
        const keys = ['palettes', 'prints', 'weights', 'eights', 'idFrom', 'idTo', 'minScore', 'maxScore', 'bitsFrom', 'bitsTo', 'paidFrom', 'paidTo'] as const;
        if (!b || typeof b !== 'object' || Object.keys(b).some((k) => !(keys as readonly string[]).includes(k))) throw 0;
        rules = {};
        for (const k of keys) {
          const v = b[k];
          if (v === undefined) continue;
          if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 0xffffffff) throw 0;
          (rules as Record<string, number>)[k] = v;
        }
      } catch {
        return text('bad rules', 400);
      }
      if (rules.minScore || rules.maxScore) rules.live = await liveTable(env);
    }
    if (await limited(env.RL_MISC, req)) return text('slow down', 429);
    // On mainnet, from the market book (every Credit for sale, kept current): no OpenSea call at all. The cursor is how
    // many of the Credits that pass have been shown. Buying prices each listing again, so a sold one just drops out.
    const bookCur = (() => {
      try {
        const c = url.searchParams.get('c');
        const o = c ? (JSON.parse(atob(c)) as { b?: unknown }) : { b: 0 };
        return typeof o.b === 'number' && Number.isInteger(o.b) && o.b >= 0 ? o.b : null;
      } catch {
        return null;
      }
    })();
    if (hasSweeper(env) && env.MARKET && bookCur !== null) {
      try {
        const bk = await marketBook(env, url, ctx);
        // A book a while behind still beats OpenSea's own pages (which can't sort by value); buying re-reads each order.
        if (bk.rows.length && Date.now() - bk.at < 30 * 60_000) {
          const ok = trait ? await predicate(env.ASSETS, url.origin, trait.rules) : rules ? await predicate(env.ASSETS, url.origin, rules) : () => true;
          // An OpenSea row without its order can't be bought through the Sweeper: left out.
          const pass = bk.rows.filter((r) => ok(Number(r[0])) && (r[2] !== 'opensea' || (r[3] && r[4])));
          // ?order=value: the most rating per ETH first (the Statements contract's score over the price).
          // ?order=rating: the highest rated first.
          const order = url.searchParams.get('order');
          // Each listing carries its Credit's score, so a page can say what it converts to without the score table.
          const sc = (await loadTable(env.ASSETS, url.origin)).score;
          if (order === 'value' || order === 'rating') {
            const s = (r: (typeof pass)[number]) => sc[Number(r[0]) - 1] ?? 0;
            const v = (r: (typeof pass)[number]) => (order === 'rating' ? s(r) : s(r) / Number(BigInt(r[1]) / 1_000_000_000n || 1n));
            pass.sort((a, b) => v(b) - v(a));
          }
          const items = pass.slice(bookCur, bookCur + LISTED_CHUNK).map((r) => {
            const l: Listing = r[2] === 'opensea' ? { id: r[0], price: r[1], source: 'opensea', hash: r[3], protocol: r[4] } : { id: r[0], price: r[1], source: r[2] as Listing['source'], ...(r[3] ? { listingId: r[3] } : {}) };
            return { ...l, url: listingUrl(env, true, l), score: sc[Number(r[0]) - 1] ?? 0 };
          });
          const next = bookCur + LISTED_CHUNK < pass.length ? btoa(JSON.stringify({ b: bookCur + LISTED_CHUNK })) : null;
          return Response.json({ items, next, preview: false, total: new Set(pass.map((r) => r[0])).size, sources: sourcesOf(env, pass.map((r) => ({ source: r[2] }))) }, { headers: { 'cache-control': 'no-store' } });
        }
      } catch (e) {
        console.warn('[listed] from OpenSea', safeError(e));
      }
    }
    // OpenSea's next page, the highest OpenSea price shown so far, OpenSea done, how many of the rest are shown.
    type Cursor = { n: string; w: string; d: boolean; i: number; p?: number };
    let cur: Cursor = { n: '', w: '-1', d: !env.OPENSEA_API_KEY, i: 0 };
    try {
      const c = url.searchParams.get('c');
      if (c && bookCur === null) cur = JSON.parse(atob(c)) as Cursor;
      if (typeof cur.n !== 'string' || !/^-?\d{1,40}$/.test(cur.w) || typeof cur.d !== 'boolean' || !Number.isInteger(cur.i) || cur.i < 0) throw 0;
    } catch {
      return text('bad cursor', 400);
    }
    try {
      const live = hasSweeper(env);
      const credits = live ? env.CREDITS : MAINNET_CREDITS;
      const ok = trait ? await predicate(env.ASSETS, url.origin, trait.rules) : rules ? await predicate(env.ASSETS, url.origin, rules) : () => true;
      const more = (await extras(env, url, ctx)).extra
        .map((e): Listing => ({ id: e.id, price: e.price, source: e.source, listingId: e.listingId }))
        .sort((a, b) => (BigInt(a.price) < BigInt(b.price) ? -1 : BigInt(a.price) > BigInt(b.price) ? 1 : 0));
      const out: Listing[] = [];
      // Merge by price: the rest's listings up to OpenSea's price reached, a chunk at a time; then OpenSea's next
      // page (OpenSea filters by the trait itself). Up to five OpenSea pages per call.
      for (let pages = 0; ; ) {
        const upTo = cur.d ? null : BigInt(cur.w);
        const start = cur.i;
        while (cur.i < more.length && cur.i - start < LISTED_CHUNK * 4 && (upTo === null || BigInt(more[cur.i].price) <= upTo)) {
          const l = more[cur.i++];
          if (ok(Number(l.id))) out.push(l);
        }
        if (out.length >= LISTED_CHUNK) break;
        if (cur.i - start >= LISTED_CHUNK * 4) continue; // a long run at one price: keep going on the rest
        if (cur.d || pages >= (rules ? 10 : 5)) break; // unfiltered for a range, so read further
        const pg = await bestPageCached(env, url, ctx, credits, cur.n, trait ? openseaTrait(trait) : undefined);
        pages++;
        out.push(...pg.items.filter((l) => ok(Number(l.id))));
        const top = pg.items.reduce((m, l) => (BigInt(l.price) > m ? BigInt(l.price) : m), BigInt(cur.w));
        const read = (cur.p ?? 0) + 1;
        // A range OpenSea can't filter (rules) reads the cheapest RANGE_DEPTH pages of the whole collection and stops,
        // so a rare range doesn't read every listing before the page can move on.
        cur = { ...cur, n: pg.next, w: top.toString(), d: !pg.next || !pg.items.length || (!!rules && read >= RANGE_DEPTH), p: read };
      }
      const items = out
        .sort((a, b) => (BigInt(a.price) < BigInt(b.price) ? -1 : BigInt(a.price) > BigInt(b.price) ? 1 : 0))
        .map((l) => ({ ...l, url: listingUrl(env, live, l) }));
      const left = !cur.d || cur.i < more.length;
      return Response.json({ items, next: left ? btoa(JSON.stringify(cur)) : null, preview: !live, sources: sourcesOf(env, more) }, { headers: { 'cache-control': 'no-store' } });
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502, headers: { 'cache-control': 'no-store' } });
    }
  }

  // A price for sweeping exactly these listings into the buyer's wallet (Sweeper.buy). Each is checked again here:
  // OpenSea's through its signed fill, CreditStrategy's and FWA's read on-chain.
  if (url.pathname === '/opensea/buyquote') {
    if (req.method !== 'POST' || !sameSite(req)) return text('forbidden', 403);
    if (!hasSweeper(env)) return text('buying is off here', 501);
    if (await limited(env.RL_QUOTE, req)) return text('slow down', 429);
    let ls: Listing[];
    let into: Address | null = null;
    let toTokens = false;
    try {
      const raw = await readBody(req, 16_000);
      if (raw === null) return text('too large', 413);
      const b = JSON.parse(raw) as { listings?: unknown; batch?: unknown; tokens?: unknown };
      if (!Array.isArray(b.listings) || !b.listings.length || b.listings.length > MAX_SWEEP) throw 0;
      // Priced for a union's sweep (the Sweeper that deposits into it fills the orders) rather than a buy to the wallet.
      if (b.batch !== undefined) {
        if (typeof b.batch !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(b.batch)) throw 0;
        into = b.batch as Address;
      }
      // Bought to the wallet through the token factory's Sweeper (then deposited by the page).
      if (b.tokens === true) {
        if (!tokenSweeper(env)) throw 0;
        toTokens = true;
      }
      ls = b.listings.map((x) => {
        const l = x as Record<string, unknown>;
        const id = String(l.id), price = String(l.price), source = String(l.source);
        if (!/^\d{1,6}$/.test(id) || !inSupply(Number(id)) || !/^\d{1,30}$/.test(price) || !['opensea', 'fwa', 'strategy', 'cc'].includes(source)) throw 0;
        if (source === 'cc' && !ccOn(env)) throw 0;
        if (source === 'opensea' && (!/^0x[0-9a-fA-F]{64}$/.test(String(l.hash)) || !/^0x[0-9a-fA-F]{40}$/.test(String(l.protocol)))) throw 0;
        if (source === 'fwa' && !/^\d{1,20}$/.test(String(l.listingId))) throw 0;
        return { id, price, source: source as Listing['source'], hash: l.hash as string | undefined, protocol: l.protocol as string | undefined, listingId: l.listingId as string | undefined };
      });
    } catch {
      return text('bad request', 400);
    }
    // Each listing is a call upstream (OpenSea's signed fill; a chain read for FWA and CreditStrategy): counted one by one.
    if (await limited(env.RL_FILL, req, ls.length)) return text('slow down', 429);
    const wanted = ls.map((l) => l.id);
    // An OpenSea listing is priced only when the market book has that very order for that Credit: our key signs fills
    // for Credits on sale here, not for any order a caller names. A book that's behind (its loop stalled) can't say,
    // so then they go as asked.
    const asked = ls.filter((l) => l.source === 'opensea');
    if (asked.length && env.MARKET) {
      const got = await book(env).getMany(asked.map((l) => l.id)).catch(() => null);
      if (got && Date.now() - got.updated < 2 * 60_000) {
        const order = new Map(got.rows.filter((r) => r[2] === 'opensea').map((r) => [String(r[0]), String(r[3]).toLowerCase()]));
        // A book row without its order (rare) can't be matched: that one goes as asked.
        ls = ls.filter((l) => l.source !== 'opensea' || order.get(l.id) === '' || order.get(l.id) === l.hash!.toLowerCase());
      }
    }
    try {
      if (into && !(await isBatch(env, url, into))) return text('not a batch', 404);
      return Response.json(await quoteListings(env, url, ls, into ? await sweeperFor(env, into) : toTokens ? tokenSweeper(env)! : env.SWEEPER), { headers: { 'cache-control': 'no-store' } });
    } catch (e) {
      // None of them still for sale: say which, so the page can take them off the grid.
      if ((e as { sold?: boolean }).sold) return Response.json({ error: safeError(e), sold: wanted }, { status: 409, headers: { 'cache-control': 'no-store' } });
      return Response.json({ error: safeError(e) }, { status: 502, headers: { 'cache-control': 'no-store' } });
    }
  }

  // Many Credits' cheapest listings at once, from the market book: { items: { id: offer | null } }, as
  // /opensea/credit/:id answers each (null: not for sale). An id the book can't price (an OpenSea row without its
  // order) is left out, for the page to ask /opensea/credit/:id. A stale or missing book is a 503: ask one by one.
  // Kept 5 s per set of ids: everyone on a Picture union's Buy tab asks for the same ones.
  if (url.pathname === '/opensea/credits') {
    if (!sameSite(req)) return text('forbidden', 403);
    const ids = [...new Set((url.searchParams.get('ids') ?? '').split(',').filter((x) => /^\d{1,6}$/.test(x) && inSupply(Number(x))))].slice(0, 100);
    if (!ids.length) return text('bad request', 400);
    if (!hasSweeper(env) || !env.MARKET) return text('no market book here', 503);
    const cache = caches.default;
    const key = new Request(`${url.origin}/opensea/credits/${env.CREDITS.toLowerCase()}/${[...ids].sort((a, b) => Number(a) - Number(b)).join('.')}`);
    const hit = await cache.match(key);
    if (hit) return hit;
    if (await limited(env.RL_MISC, req)) return text('slow down', 429);
    const got = await book(env).getMany(ids).catch(() => null);
    if (!got || Date.now() - got.updated > 2 * 60_000) return text('the market book is behind', 503);
    const items: Record<string, unknown> = Object.fromEntries(ids.map((id) => [id, null]));
    for (const e of got.rows) {
      const [eid, eprice, esource, ea, eb] = e.map(String);
      if (esource === 'opensea' && !(ea && eb)) {
        delete items[eid]; // no order to buy it by: the page asks for it alone
        continue;
      }
      const l: Listing = esource === 'opensea' ? { id: eid, price: eprice, source: 'opensea', hash: ea, protocol: eb } : { id: eid, price: eprice, source: esource as Listing['source'], listingId: ea || undefined };
      items[eid] = {
        price: l.price,
        source: l.source,
        contract: l.source === 'strategy' ? addrOrNull(env.STRATEGY) : l.source === 'fwa' ? addrOrNull(env.FWA_MARKET) : null,
        listingId: l.listingId ?? null,
        hash: l.hash ?? null,
        protocol: l.protocol ?? null,
        url: listingUrl(env, true, l),
        preview: false,
      };
    }
    const res = Response.json({ items }, { headers: { 'cache-control': 'public, max-age=5' } });
    ctx.waitUntil(cache.put(key, res.clone()));
    return res;
  }

  // One Credit's cheapest listing (OpenSea, CreditStrategy or FWA), for its page. Without a Sweeper (testnets) it's
  // the mainnet Credit of the same number, as a preview. Cached 20 s per Credit (its page reads it again every
  // 20 s), so a busy page costs OpenSea one call per 20 s.
  const listed = url.pathname.match(/^\/opensea\/credit\/(\d{1,6})$/);
  if (listed) {
    if (!env.OPENSEA_API_KEY && !offOpenSea(env)) return text('OpenSea is not configured', 501);
    if (!sameSite(req)) return text('forbidden', 403);
    const id = Number(listed[1]);
    if (!inSupply(id)) return text('no such credit', 404);
    const live = hasSweeper(env);
    const credits = live ? env.CREDITS : MAINNET_CREDITS;
    const cache = caches.default;
    const key = new Request(`${url.origin}/opensea/credit/${credits.toLowerCase()}/${id}`);
    const hit = await cache.match(key);
    if (hit) return hit;
    if (await limited(env.RL_MISC, req)) return text('slow down', 429);
    // From the market book first (every listing, rebuilt every 5 minutes): no OpenSea call for a Credit it has.
    // Buying still asks OpenSea for a fresh signed order, so one that sold since just drops out then.
    if (live && env.MARKET) {
      const got = await book(env).get(String(id)).catch(() => null);
      const fresh = !!got && Date.now() - got.updated < 2 * 60_000; // the loop touches it every ~10 s
      const e = got?.row;
      // Not in a fresh book: not for sale anywhere we buy from, no need to ask OpenSea.
      if (fresh && !e) {
        const res = Response.json({ price: null, preview: false }, { headers: { 'cache-control': 'public, max-age=10' } });
        ctx.waitUntil(cache.put(key, res.clone()));
        return res;
      }
      // A listed row counts only from a fresh book too: a stalled loop must not keep selling a Credit that sold.
      if (fresh && e && (e[2] !== 'opensea' || (e[3] && e[4]))) {
        const [eid, eprice, esource, ea, eb] = e.map(String);
        const l: Listing = esource === 'opensea' ? { id: eid, price: eprice, source: 'opensea', hash: ea, protocol: eb } : { id: eid, price: eprice, source: esource as Listing['source'], listingId: ea || undefined };
        const res = Response.json(
          {
            price: l.price,
            source: l.source,
            contract: l.source === 'strategy' ? addrOrNull(env.STRATEGY) : l.source === 'fwa' ? addrOrNull(env.FWA_MARKET) : null,
            listingId: l.listingId ?? null,
            hash: l.hash ?? null,
            protocol: l.protocol ?? null,
            url: listingUrl(env, live, l),
            preview: false,
          },
          { headers: { 'cache-control': 'public, max-age=10' } },
        );
        ctx.waitUntil(cache.put(key, res.clone()));
        return res;
      }
    }
    try {
      const main = mainClient(env);
      const strategy = addrOrNull(env.STRATEGY);
      const [os, held, fwa] = await Promise.all([
        env.OPENSEA_API_KEY
          ? best(env.OPENSEA_API_KEY, env.OPENSEA_SLUG, credits, id).then(async (l) => {
              // A listing whose seller no longer holds the Credit is dead: say nothing.
              if (!l) return null;
              const c = live ? client(env) : createPublicClient({ transport: http(env.ENS_RPC || 'https://eth.drpc.org', { timeout: 8_000 }) });
              const holder = await c.readContract({ address: credits, abi: creditsAbi, functionName: 'ownerOf', args: [BigInt(id)] }).catch(() => null);
              return holder && holder.toLowerCase() === l.seller.toLowerCase() ? l : null;
            })
          : null,
        strategy ? main.readContract({ address: strategy, abi: strategyAbi, functionName: 'nftForSale', args: [BigInt(id)] }).catch(() => 0n) : 0n,
        fwaListings(env, url, ctx).then((ls) => ls.find((l) => l.id === String(id)) ?? null),
      ]);
      const cc = await ccOf(env);
      const pile = cc ? ((await main.readContract({ address: cc.controller, abi: ccAbi, functionName: 'creditPrice', args: [BigInt(id)] }).catch(() => 0n)) as bigint) : 0n;
      const offers: Listing[] = [];
      if (pile > 0n) offers.push({ id: String(id), price: pile.toString(), source: 'cc' });
      if (os !== null) offers.push({ id: String(id), price: os.price.toString(), source: 'opensea', hash: os.hash, protocol: os.protocol });
      if (held > 0n) offers.push({ id: String(id), price: held.toString(), source: 'strategy' });
      if (fwa) offers.push({ id: String(id), price: fwa.price, source: 'fwa', listingId: fwa.listingId });
      offers.sort((a, b) => (BigInt(a.price) < BigInt(b.price) ? -1 : 1));
      const l = offers[0];
      const res = Response.json(
        l
          ? {
              price: l.price,
              source: l.source,
              // Where to buy it in-app: the strategy sells a held Credit itself; FWA's market by listing id.
              contract: l.source === 'strategy' ? addrOrNull(env.STRATEGY) : l.source === 'fwa' ? addrOrNull(env.FWA_MARKET) : null,
              listingId: l.listingId ?? null,
              // An OpenSea order, bought in-app through the Sweeper (Sweeper.buy), like a sweep of one.
              hash: l.hash ?? null,
              protocol: l.protocol ?? null,
              url: listingUrl(env, live, l),
              preview: !live,
            }
          : { price: null, preview: !live },
        { headers: { 'cache-control': 'public, max-age=60' } },
      );
      ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502, headers: { 'cache-control': 'no-store' } });
    }
  }

  // About became the homepage: /about and /how land there, any chapter as the homepage scrolled to it. The FAQ
  // grew into /docs: /faq and /about/faq land on it.
  if (/^\/(?:faq|(?:about|how)\/faq)\/?$/.test(url.pathname)) return Response.redirect(`${url.origin}/docs`, 301);
  const about = url.pathname.match(/^\/(?:about|how)(?:\/([a-z-]+))?\/?$/);
  if (about) return Response.redirect(`${url.origin}/${about[1] ? `#${about[1]}` : ''}`, 301);

  // The Activity page moved from /live: old links land on it.
  if (url.pathname === '/live') return Response.redirect(`${url.origin}/activity${url.search}`, 301);

  // /activity.json: what wallets have done on the site, newest first (activity.ts), served in slices:
  //   ?limit=100 (max 1000)  ?after=<tx>:<i>:<kind> (the last row you have)  ?union=0x… or ?member=0x…  ?kind=bid
  //   ?last  ?bids
  // Every slice is cut from the feed as activityAll keeps it: the newest rows and the bids from their small parts.
  if (url.pathname === '/activity.json') {
    // Local preview without an RPC key: .dev.vars can point this at the live site's feed.
    if (env.ACTIVITY_MIRROR) return fetch(env.ACTIVITY_MIRROR + url.search);
    try {
      const q = url.searchParams;
      const union = q.get('union')?.toLowerCase(), member = q.get('member')?.toLowerCase(), after = q.get('after'), kind = q.get('kind');
      const limit = Math.min(Math.max(Number(q.get('limit')) || 100, 1), 1000);
      const part: FeedPart = q.has('bids') || kind === 'bid' ? 'bids' : q.has('last') || union || member || after || kind || limit > RECENT_ROWS ? 'all' : 'recent';
      const all = await activityAll(env, url, ctx, part);
      // ?last: when each union last took a Credit (a deposit, a buy straight into it, or a sale to the vault, which puts
      // the Credits in it): { union: unix seconds }.
      if (q.has('last')) {
        const last: Record<string, number> = {};
        for (const x of all) if (x.union && x.time && (x.kind === 'deposited' || x.kind === 'sold' || (x.kind === 'bought' && x.intoUnion))) last[x.union.toLowerCase()] ??= x.time;
        return Response.json({ last }, { headers: { 'cache-control': 'public, max-age=15' } });
      }
      // ?bids: how many bids each union's auction has taken: { union: count }.
      if (q.has('bids')) {
        const bids: Record<string, number> = {};
        for (const x of all) if (x.kind === 'bid' && x.union) bids[x.union.toLowerCase()] = (bids[x.union.toLowerCase()] ?? 0) + 1;
        return Response.json({ bids }, { headers: { 'cache-control': 'public, max-age=15' } });
      }
      let rows = union ? all.filter((x) => x.union?.toLowerCase() === union) : member ? all.filter((x) => x.who.toLowerCase() === member) : all;
      if (kind) rows = rows.filter((x) => x.kind === kind);
      if (after) {
        const k = rows.findIndex((x) => `${x.tx}:${x.i}:${x.kind}` === after);
        rows = k < 0 ? [] : rows.slice(k + 1);
      }
      return Response.json({ items: rows.slice(0, limit), more: rows.length > limit }, { headers: { 'cache-control': 'public, max-age=15' } });
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502, headers: { 'cache-control': 'no-store' } });
    }
  }

  // Bid history for a party's auction, newest first. ?v= is the high bid the page shows: the answer for it never
  // changes, so it's kept a day. It comes from the Activity feed (read once for the site); when the feed doesn't have
  // that bid yet, the ChainBook reads it now (one read for everyone asking). Without the ChainBook, from the chain's
  // Bid events: the scan starts near the assembly time (12 s blocks, with margin) and walks forward in windows public
  // RPCs accept.
  const bids = url.pathname.match(/^\/bids\/(0x[0-9a-fA-F]{40})$/);
  if (bids) {
    const cache = caches.default;
    const v = url.searchParams.get('v');
    const named = !!v && /^\d{1,30}$/.test(v);
    const key = new Request(url.origin + url.pathname.toLowerCase() + (named ? `?v=${v}` : ''));
    const hit = await cache.match(key);
    if (hit) return hit;
    if (await limited(env.RL_MISC, req)) return text('slow down', 429);
    const batch = bids[1].toLowerCase() as Address;
    if (!(await isBatch(env, url, batch))) return text('not a batch', 404);
    const book = chainBook(env);
    if (book) {
      try {
        const of = (items: Activity[]) => items.filter((x) => x.kind === 'bid' && x.union?.toLowerCase() === batch);
        let rows = of(await activityAll(env, url, ctx, 'bids'));
        if (named && v !== '0' && rows[0]?.eth !== v) rows = of(JSON.parse((await book.activity(2_000, 'bids')).body) as Activity[]);
        const whole = !named || v === '0' || rows[0]?.eth === v;
        const out = rows.map((x) => ({ bidder: x.who, amount: x.eth ?? '0', end: 0, block: x.block, tx: x.tx, time: x.time }));
        const res = Response.json({ bids: out }, { headers: { 'cache-control': `public, max-age=${named && whole ? 86400 : 5}` } });
        ctx.waitUntil(cache.put(key, res.clone()));
        return res;
      } catch (e) {
        console.warn('[bids] from the chain', safeError(e));
      }
    }
    try {
      const c = client(env);
      const [assembledAt, head] = await Promise.all([
        c.readContract({ address: batch, abi: batchAbi, functionName: 'assembledAt' }),
        c.getBlockNumber(),
      ]);
      const out: { bidder: string; amount: string; end: number; block: number; tx: string; time: number }[] = [];
      if (Number(assembledAt) > 0) {
        const since = Math.max(0, Math.floor(Date.now() / 1000) - Number(assembledAt));
        let from = head - BigInt(Math.ceil(since / 12) + 2_000);
        if (from < 0n) from = 0n;
        const event = parseAbiItem('event Bid(address indexed bidder, uint256 amount, uint64 auctionEnd)');
        const logs = [] as Awaited<ReturnType<typeof c.getLogs<typeof event>>>;
        for (let f = from; f <= head; f += 45_000n) {
          const t = f + 44_999n > head ? head : f + 44_999n;
          logs.push(...(await c.getLogs({ address: batch, event, fromBlock: f, toBlock: t })));
        }
        const blocks = new Map<bigint, number>();
        await Promise.all(
          [...new Set(logs.map((l) => l.blockNumber))].map(async (n) => blocks.set(n, Number((await c.getBlock({ blockNumber: n })).timestamp))),
        );
        for (const l of logs) {
          out.push({ bidder: l.args.bidder!, amount: String(l.args.amount), end: Number(l.args.auctionEnd), block: Number(l.blockNumber), tx: l.transactionHash, time: blocks.get(l.blockNumber) ?? 0 });
        }
        out.sort((a, b) => b.block - a.block || b.time - a.time);
      }
      const res = Response.json({ bids: out }, { headers: { 'cache-control': 'public, max-age=15' } });
      ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    } catch (e) {
      return Response.json({ error: safeError(e) }, { status: 502 });
    }
  }

  // /owner/<id>: who holds a Credit of the real edition right now (for the About wall's hover card).
  const owner = url.pathname.match(/^\/owner\/(\d{1,6})$/);
  if (owner) {
    const cache = caches.default;
    const key = new Request(url.origin + url.pathname);
    const hit = await cache.match(key);
    if (hit) return hit;
    if (await limited(env.RL_MISC, req)) return text('slow down', 429);
    const rpc = env.ENS_RPC || (env.CHAIN_ID === '1' ? rpcUrl(env) : 'https://eth.drpc.org');
    const c = createPublicClient({ chain: mainnet, transport: http(rpc, { timeout: 5_000 }), ccipRead: false });
    let who: string | null = null;
    try {
      who = await c.readContract({ address: MAINNET_CREDITS, abi: creditsAbi, functionName: 'ownerOf', args: [BigInt(owner[1])] });
    } catch {} // burned, or the RPC is down: say nothing rather than guess
    const res = Response.json({ owner: who }, { headers: { 'cache-control': `public, max-age=${who ? 300 : 60}` } });
    ctx.waitUntil(cache.put(key, res.clone()));
    return res;
  }

  // A name's address (always from mainnet), for typing friends' names on the Printer. Cached an hour.
  const named = url.pathname.match(/^\/ens\/name\/([a-z0-9\-_.]{3,100}\.[a-z]{2,20})$/i);
  if (named) {
    const cache = caches.default;
    const key = new Request(url.origin + url.pathname.toLowerCase());
    const hit = await cache.match(key);
    if (hit) return hit;
    if (await limited(env.RL_MISC, req)) return text('slow down', 429);
    const rpc = env.ENS_RPC || (env.CHAIN_ID === '1' ? rpcUrl(env) : 'https://eth.drpc.org');
    const c = createPublicClient({ chain: mainnet, transport: http(rpc, { timeout: 5_000 }), ccipRead: namesCcip });
    try {
      const address = await c.getEnsAddress({ name: normalize(named[1]) });
      const res = Response.json({ address }, { headers: { 'cache-control': `public, max-age=${address ? 3600 : 300}` } });
      ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    } catch {
      return Response.json({ address: null }, { headers: { 'cache-control': 'no-store' } });
    }
  }

  const ens = url.pathname.match(/^\/ens\/(0x[0-9a-fA-F]{40})$/);
  if (ens) {
    const r = await ensOf(env, url, ctx, ens[1].toLowerCase() as Address, () => limited(env.RL_MISC, req));
    if (!r) return text('slow down', 429);
    return new Response(JSON.stringify({ name: r.name, avatar: r.avatar }), { headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${r.ttl}` } });
  }
  // Many at once, as a page's names come in one request: /ens?a=0x…,0x… (up to 50) → { "0x…": { name, avatar } }.
  if (url.pathname === '/ens') {
    if (!sameSite(req)) return text('forbidden', 403);
    const list = [...new Set((url.searchParams.get('a') ?? '').toLowerCase().split(','))].filter((a) => /^0x[0-9a-f]{40}$/.test(a)).slice(0, 50) as Address[];
    if (!list.length) return text('bad request', 400);
    if (await limited(env.RL_MISC, req)) return text('slow down', 429);
    const out: Record<string, { name: string | null; avatar: string | null }> = {};
    let ttl = 86400;
    // Each lookup kept nowhere is a chain read, and counts against the limit on its own. Past the limit the rest are
    // left out (the page shows those as addresses), and the answer isn't kept long.
    let over = false;
    const gate = async () => over || (over = await limited(env.RL_MISC, req));
    for (let i = 0; i < list.length; i += 10)
      await Promise.all(
        list.slice(i, i + 10).map(async (a) => {
          const r = await ensOf(env, url, ctx, a, gate);
          if (!r) return;
          out[a] = { name: r.name, avatar: r.avatar };
          ttl = Math.min(ttl, r.ttl);
        }),
      );
    return Response.json(out, { headers: { 'cache-control': `public, max-age=${over ? 60 : ttl}` } });
  }

  // /avatar/<ens name>: the name's avatar at 96 px (ENS serves the original, often megabytes, for a 20 px face).
  // Resized once by wsrv.nl and kept at the edge a week; no avatar is a 404 kept a day.
  const av = url.pathname.match(/^\/avatar\/([^/]{1,300})$/);
  if (av) {
    let name: string;
    try {
      name = decodeURIComponent(av[1]).toLowerCase();
    } catch {
      return text('bad name', 400);
    }
    if (!/^[^\s/?#]{1,255}$/.test(name)) return text('bad name', 400);
    const cache = caches.default;
    const key = new Request(`${url.origin}/avatar/v2/${encodeURIComponent(name)}`); // v2: none is a 204
    const hit = await cache.match(key);
    if (hit) return hit;
    if (await limited(env.RL_MISC, req)) return text('slow down', 429);
    const src = `https://metadata.ens.domains/mainnet/avatar/${encodeURIComponent(name)}`;
    const r = await fetch(`https://wsrv.nl/?url=${encodeURIComponent(src)}&w=96&h=96&fit=cover&output=webp`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
    const type = r?.headers.get('content-type') ?? '';
    if (r?.ok && type.startsWith('image/')) {
      const res = new Response(r.body, { headers: { 'content-type': type, 'cache-control': 'public, max-age=604800' } });
      ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    }
    // No avatar (a 404 from ENS) is kept; a slow or failing resizer is not, so the next viewer tries again. An empty
    // 204, not a 404: the face keeps its mark, and the console stays clean.
    const none = r?.status === 404;
    const miss = new Response(null, { status: 204, headers: { 'cache-control': none ? 'public, max-age=86400' : 'no-store' } });
    if (none) ctx.waitUntil(cache.put(key, miss.clone()));
    return miss;
  }

  // /art/<id>.svg and /art/<contract>/<id>.svg: the configured Credits. /art/mainnet/<id>.svg: the real
  // edition, for previews of Credits you don't hold, on any network.
  const art = url.pathname.match(/^\/art\/(?:(mainnet)\/|0x[0-9a-fA-F]{40}\/)?(\d{1,7})\.svg$/);
  if (art) {
    const real = art[1] === 'mainnet' && env.CHAIN_ID !== '1';
    const creditsAddr = real ? MAINNET_CREDITS : env.CREDITS;
    // Keyed by contract too: art never changes for a given Credits, but the contract can (testnets).
    const cache = caches.default;
    const key = new Request(`${url.origin}/art/${creditsAddr.toLowerCase()}/${Number(art[2])}.svg`);
    const hit = await cache.match(key);
    if (hit) return hit;
    if (!inSupply(Number(art[2]))) return new Response('no such credit', { status: 404, headers: { 'cache-control': 'public, max-age=86400' } });
    // Even opened directly, the SVG can run nothing and reach nothing.
    const svgHeaders = { 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox" };
    const svgResponse = (svg: string) =>
      new Response(svg, { headers: { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=31536000, immutable', ...svgHeaders } });
    // The colo cache is per data center; KV keeps each Credit's art once for all of them, so the chain is read once
    // per Credit, not once per Credit per data center.
    const kept = await keptGet(env, `art:${creditsAddr.toLowerCase()}:${Number(art[2])}`);
    if (kept) {
      const res = svgResponse(kept);
      ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    }
    if (await limited(env.RL_ART, req)) return text('slow down', 429);
    const c = real
      ? createPublicClient({ transport: http(env.ENS_RPC || 'https://eth.drpc.org', { timeout: 8_000 }) })
      : client(env);
    const id = BigInt(art[2]);
    try {
      // The art contract is read once per isolate (artOf), not per Credit.
      const [seed, ts, artAddr] = await Promise.all([
        c.readContract({ address: creditsAddr, abi: creditsAbi, functionName: 'seedOf', args: [id] }),
        c.readContract({ address: creditsAddr, abi: creditsAbi, functionName: 'timestampOf', args: [id] }),
        artOf(env, creditsAddr, c).then((a) => {
          if (!a) throw new Error('no art contract');
          return a as Address;
        }),
      ]);
      if (/^0x0+$/.test(seed)) {
        const miss = new Response('no such credit', { status: 404, headers: { 'cache-control': 'public, max-age=300' } });
        ctx.waitUntil(cache.put(key, miss.clone()));
        return miss;
      }
      const svg = await c.readContract({ address: artAddr, abi: creditArtAbi, functionName: 'svg', args: [seed, ts] });
      const res = svgResponse(svg);
      ctx.waitUntil(Promise.all([cache.put(key, res.clone()), keptPut(env, `art:${creditsAddr.toLowerCase()}:${Number(art[2])}`, svg)]));
      return res;
    } catch {
      // Remembered here for a few seconds, so a page of these while the RPC is down isn't 3 calls per image.
      const res = new Response('art unavailable', { status: 502, headers: { ...svgHeaders, 'cache-control': 'no-store' } });
      ctx.waitUntil(cache.put(key, new Response('art unavailable', { status: 502, headers: { ...svgHeaders, 'cache-control': 'public, max-age=10' } })));
      return res;
    }
  }

  // /bar/<n>.svg: Bar #n as the edition draws it, framed to its number for the site's small tiles (frameBar). Fixed once
  // minted and kept after a melt, so each data center keeps it a year. A number not made yet is a preview in the pool's
  // colors (the mix an ETH mint through the pool deposits, as the edition's own page shows it), kept a minute.
  const bar = url.pathname.match(/^\/bar\/([1-9]\d{0,4})\.svg$/);
  if (bar) {
    const cache = caches.default;
    const n = BigInt(bar[1]);
    const key = new Request(`${url.origin}/bar/${n}.svg`);
    const hit = await cache.match(key);
    if (hit) return hit;
    const svgHeaders = { 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox" };
    const edition = addrOrNull(env.BARS_EDITION), token = addrOrNull(env.BALANCE_TOKEN);
    if (!edition || !token || n > 10_000n) return new Response('no such Bar', { status: 404, headers: { ...svgHeaders, 'cache-control': 'public, max-age=60' } });
    if (await limited(env.RL_ART, req)) return text('slow down', 429);
    const c = client(env);
    try {
      const made = n <= ((await c.readContract({ address: edition, abi: barArtAbi, functionName: 'minted' })) as bigint);
      const svg = made
        ? await c.readContract({ address: edition, abi: barArtAbi, functionName: 'image', args: [n] })
        : await c.readContract({ address: edition, abi: barArtAbi, functionName: 'art', args: [n, inkShare(await c.readContract({ address: token, abi: barArtAbi, functionName: 'inkOf', args: [POOL_MANAGER] }), n * 10n ** 18n)] });
      const res = new Response(frameBar(svg, bar[1].length), { headers: { 'content-type': 'image/svg+xml', 'cache-control': made ? 'public, max-age=31536000, immutable' : 'public, max-age=60', ...svgHeaders } });
      ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    } catch {
      return new Response('Bar unavailable', { status: 502, headers: { ...svgHeaders, 'cache-control': 'no-store' } });
    }
  }

  // /statement/<id>.svg: a Statement as Jack's contract draws it, for burned unions' pages and cards. Read from the
  // Statements the factory's burn contract mints into (statementSVG, else the image in tokenURI). The drawing only
  // changes when its owner switches its format or overprints it, so each data center keeps it 10 minutes.
  const stmt = url.pathname.match(/^\/statement\/(\d{1,7})\.svg$/);
  if (stmt) {
    const cache = caches.default;
    const key = new Request(`${url.origin}/statement/${Number(stmt[1])}.svg`);
    const hit = await cache.match(key);
    if (hit) return hit;
    const svgHeaders = { 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox" };
    const miss = (why: string, age: number) => new Response(why, { status: 404, headers: { ...svgHeaders, 'cache-control': age ? `public, max-age=${age}` : 'no-store' } });
    if (await limited(env.RL_ART, req)) return text('slow down', 429);
    const statements = await statementsOf(env);
    if (!statements) return miss('no Statements yet', 60);
    // Statements are numbered from 1 to supply(), which counts every one made (burned ones too): past it there is
    // nothing to read. The count is kept 15 s per isolate, and read again (at most every 2 s) for an id just past
    // it, so a Statement made a moment ago shows at once.
    const n = Number(stmt[1]);
    let made = await statementCount(env, statements, 15_000);
    if (made !== null && n > made) made = await statementCount(env, statements, 2_000);
    if (n < 1 || (made !== null && n > made)) return miss('no such Statement', 0);
    const c = client(env);
    const id = BigInt(n);
    let svg: string | null = null, answered = true;
    try {
      svg = await c.readContract({ address: statements, abi: statementsAbi, functionName: 'statementSVG', args: [id] });
    } catch (e) {
      try {
        svg = imageOf(await c.readContract({ address: statements, abi: statementsAbi, functionName: 'tokenURI', args: [id] }));
      } catch (e2) {
        answered = refused(e) && refused(e2);
      }
    }
    if (!svg || !svg.includes('<svg')) {
      // The contract said no (a burned Statement): kept here 10 minutes. A read that failed isn't kept.
      if (!answered) return new Response('Statement unavailable', { status: 502, headers: { ...svgHeaders, 'cache-control': 'no-store' } });
      const res = miss('no such Statement', 600);
      ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    }
    const res = new Response(svg, { headers: { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=600', ...svgHeaders } });
    ctx.waitUntil(cache.put(key, res.clone()));
    return res;
  }

  // /balance-art/<wallet>.json: a wallet's Balance, the artwork BALANCE mints a wallet the first time it receives any
  // (it never moves), as its contract draws it: { artwork, id, svg }, or id 0 for a wallet without one. The drawing
  // follows the wallet's BALANCE, so each data center keeps it a minute.
  const wallet = url.pathname.match(/^\/balance-art\/(0x[0-9a-fA-F]{40})\.json$/);
  if (wallet) {
    const cache = caches.default;
    const key = new Request(`${url.origin}/balance-art/${wallet[1].toLowerCase()}.json`);
    const hit = await cache.match(key);
    if (hit) return hit;
    if (await limited(env.RL_ART, req)) return text('slow down', 429);
    const reply = (body: object, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': status === 200 ? 'public, max-age=60' : 'no-store' } });
    const token = await tokenOf(env, ctx);
    const artwork = token ? await artworkOf(env, token, ctx) : null;
    if (!artwork) return reply({ id: 0 });
    const c = client(env);
    try {
      const id = (await c.readContract({ address: artwork, abi: balanceArtAbi, functionName: 'tokenIdOf', args: [wallet[1] as Address] })) as bigint;
      const svg = id ? imageOf(await c.readContract({ address: artwork, abi: balanceArtAbi, functionName: 'tokenURI', args: [id] })) : null;
      const res = reply(id && svg?.includes('<svg') ? { artwork, id: Number(id), svg } : { artwork, id: 0 });
      ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    } catch {
      return reply({ error: 'Balance unavailable' }, 502);
    }
  }

  // /balance-art/<id>.json: one Balance as its contract draws and describes it: { artwork, id, owner, svg, attributes },
  // or 404 for a number not minted yet. Its drawing and numbers follow its wallet's BALANCE: a minute per data center.
  const nft = url.pathname.match(/^\/balance-art\/(\d{1,7})\.json$/);
  if (nft) {
    const cache = caches.default;
    const key = new Request(`${url.origin}/balance-art/${Number(nft[1])}.json`);
    const hit = await cache.match(key);
    if (hit) return hit;
    if (await limited(env.RL_ART, req)) return text('slow down', 429);
    const reply = (body: object, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': status === 502 ? 'no-store' : 'public, max-age=60' } });
    const token = await tokenOf(env, ctx);
    const artwork = token ? await artworkOf(env, token, ctx) : null;
    if (!artwork) return reply({ id: 0 }, 404);
    const c = client(env);
    const id = BigInt(nft[1]);
    let owner: Address, uri: string;
    try {
      [owner, uri] = await Promise.all([
        c.readContract({ address: artwork, abi: balanceArtAbi, functionName: 'ownerOf', args: [id] }) as Promise<Address>,
        c.readContract({ address: artwork, abi: balanceArtAbi, functionName: 'tokenURI', args: [id] }) as Promise<string>,
      ]);
    } catch (e) {
      // Not minted: the contract says no. A read that failed isn't kept.
      if (!refused(e)) return reply({ error: 'Balance unavailable' }, 502);
      const res = reply({ id: 0 }, 404);
      ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    }
    const svg = imageOf(uri);
    const res = svg?.includes('<svg') ? reply({ artwork, id: Number(id), owner, svg, attributes: attributesOf(uri) }) : reply({ error: 'Balance unavailable' }, 502);
    if (res.status === 200) ctx.waitUntil(cache.put(key, res.clone()));
    return res;
  }

  // Link cards drawn per party (and made-up ones for /og).
  const drawn = url.pathname.match(/^\/og\/(party|sample)\/([0-9a-zA-Zx]+)\.png$/);
  if (drawn) return linkCard(req, env, url, ctx, drawn[1], drawn[2]);
  // A Credit's card: its art from the edition, drawn once and cached a day.
  const creditPng = url.pathname.match(/^\/og\/credit\/(\d{1,6})\.png$/);
  if (creditPng) {
    const id = Number(creditPng[1]);
    const generic = () => env.ASSETS.fetch(new Request(new URL('/og/home.png', url)));
    if (!inSupply(id)) return generic();
    const cache = caches.default;
    const key = new Request(`${url.origin}/og/credit/v3/${id}.png`); // v: the card's design
    const hit = await cache.match(key);
    if (hit) return hit;
    const pngHeaders = { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' };
    const kept = await keptPng(env, `og:credit:v3:${id}`);
    if (kept) {
      const res = new Response(kept, { headers: pngHeaders });
      ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    }
    if (await limited(env.RL_MISC, req)) return generic();
    const [facts, [print]] = await Promise.all([creditFacts(env, url, id).catch(() => null), printsFor(env, [id])]);
    // Drawn from the chain it's exact for good. Without the chain there is no exact art (wall.bin keeps only the
    // registered grid: no misprints, paper or marks), and sites keep the first image they fetch, so the site's card.
    if (!print) return generic();
    const png = await drawCredit(env.ASSETS, url.origin, id, facts, print);
    const res = new Response(png, { headers: pngHeaders });
    ctx.waitUntil(Promise.all([cache.put(key, res.clone()), keptPut(env, `og:credit:v3:${id}`, png, 86400)]));
    return res;
  }

  // Pages: the app shell with this route's link-preview tags; a party page describes that party.
  let card = req.method === 'GET' ? cardFor(url.pathname) : null;
  const party = url.pathname.match(/^\/(?:union|party|b)\/(0x[0-9a-fA-F]{40})$/)?.[1];
  // Each party page costs RPC reads, so it is rate limited; over the limit, or not one of ours, it gets the generic card.
  const creditId = url.pathname.match(/^\/credit\/(\d{1,6})$/)?.[1];
  if (card && creditId && inSupply(Number(creditId))) card = creditCard(Number(creditId));
  // /credits: the edition's real count.
  if (card && url.pathname.replace(/\/$/, '') === '/credits') card = (await load(env.ASSETS, url.origin).then((t) => creditsCard(t.length)).catch(() => null)) ?? card;
  // A trait page (/weight/sparse): its name and how many Credits in the edition have it.
  const traitAt = req.method === 'GET' ? url.pathname.match(/^\/(palette|eights|print|weight)\/([^/]+)\/?$/) : null;
  const trait = traitAt ? (() => { try { return parseTrait(traitAt[1], traitAt[2]); } catch { return null; } })() : null;
  if (trait) card = traitCard(trait.name, (await match(env.ASSETS, url.origin, trait.rules, 1).catch(() => null))?.count ?? null);
  // A time window (/time?from=&to=): how many Credits were paid in it.
  const paidFrom = Number(url.searchParams.get('from')), paidTo = Number(url.searchParams.get('to'));
  if (card && url.pathname === '/time' && paidFrom > 0 && paidTo >= paidFrom && paidTo < 2 ** 32)
    card = (await match(env.ASSETS, url.origin, { paidFrom, paidTo }, 1).then((m) => timeCard(m.count)).catch(() => null)) ?? card;
  // A range (/rating?min=443.1&max=800, /bits?min=20&max=40): how many Credits are in it.
  const rMin = Number(url.searchParams.get('min')), rMax = Number(url.searchParams.get('max'));
  if (card && (url.pathname === '/rating' || url.pathname === '/bits') && url.searchParams.has('min') && url.searchParams.has('max') && Number.isFinite(rMin) && Number.isFinite(rMax) && rMin <= rMax) {
    const rating = url.pathname === '/rating';
    const lo = rating ? Math.max(800, Math.min(8000, Math.round(rMin * 10))) : Math.max(0, Math.min(256, Math.round(rMin)));
    const hi = rating ? Math.max(800, Math.min(8000, Math.round(rMax * 10))) : Math.max(0, Math.min(256, Math.round(rMax)));
    const rules = rating ? { minScore: lo, maxScore: hi, live: await liveTable(env) } : { bitsFrom: lo, bitsTo: hi };
    const show = (x: number) => (rating ? (x / 10).toFixed(1) : String(x));
    card = (await match(env.ASSETS, url.origin, rules, 1).then((m) => rangeCard(rating ? 'rating' : 'bits', m.count, show(lo), show(hi))).catch(() => null)) ?? card;
  }
  if (card && party && !(await limited(env.RL_MISC, req)) && (await isBatch(env, url, party.toLowerCase() as Address))) {
    const p = await readParty(env, party as Address, url, ctx).catch(() => null);
    if (p) card = partyCard(party, p.name, ruleLine(p.filter, p.allowlistSize));
  }
  if (card) {
    const shell = await env.ASSETS.fetch(new Request(new URL('/', url), req));
    const [facts, seed] = await Promise.all([pageFacts(env, url, ctx), url.pathname === '/credits' ? creditsSeed(env, url, ctx) : '']);
    if (shell.ok && (shell.headers.get('content-type') ?? '').includes('text/html')) return withCard(shell, card, url, bootHead(env, url, facts) + seed);
    return shell;
  }

  return env.ASSETS.fetch(req);
}

/// Pages that read the union list: it starts loading alongside the scripts instead of after them.
const LISTS = /^\/(unions|parties|auctions|me|member|credit|credits|palette|eights|print|weight|time|rating|bits|og|create)(\/|$)/;
/// Into every page's head: the app's config, so the first draw doesn't wait on /config.json, and on pages that
/// list Credit Unions a preload of the union index. `facts` (pageFacts) ride along when there's a read of them.
/// /credits' first page of listings in its own HTML (most $BALANCE per ETH, the default order), so its tiles draw as
/// soon as the app runs, and their art asked for as the page arrives. Left out when the book is slow to answer: the
/// page reads it itself then, as before.
const SEED_URL = '/opensea/listed?order=value';
async function creditsSeed(env: Env, url: URL, ctx: ExecutionContext): Promise<string> {
  const res = await Promise.race([
    handler.fetch(new Request(url.origin + SEED_URL), env, ctx).catch(() => null),
    new Promise<null>((r) => setTimeout(() => r(null), 400)),
  ]);
  if (!res?.ok) return '';
  const body = await res.text();
  const ids = ((JSON.parse(body) as { items?: { id: string }[] }).items ?? []).slice(0, 24).map((x) => x.id);
  const credits = env.CREDITS.toLowerCase();
  return `\n  <script type="application/json" id="seed-listed" data-url="${SEED_URL}">${body.replace(/</g, '\\u003c')}</script>${ids.map((id) => `\n  <link rel="preload" href="/art/${credits}/${Number(id)}.svg" as="image">`).join('')}`;
}

function bootHead(env: Env, url: URL, facts?: Facts | null) {
  const config = `<script type="application/json" id="config">${JSON.stringify({ ...publicConfig(env), ...facts }).replace(/</g, '\\u003c')}</script>`;
  const preload = (path: string) => `${config}\n  <link rel="preload" href="${path}" as="fetch" crossorigin="anonymous">`;
  if (url.pathname === '/balance' && env.TOKEN_FACTORY) return preload('/token-batches.json');
  return LISTS.test(url.pathname) && url.pathname !== '/credits' ? preload('/unions.json') : config;
}

/// What every page shows of the chain that seldom changes, written into the page with its config so no visit reads it
/// itself: burning's state (the factory's burn contract, fixed for good once set, or the one proposed and when it can
/// turn on), the Sweeper's fee, and how many auctions are live (the nav's count), with when that was read (factsAt).
/// Read behind the response once a copy is FACTS_MS old; a copy up to FACTS_KEEP old is still handed out (this
/// isolate's, else the colo's), so a page never waits on the chain for it. With none (a new isolate in a quiet data
/// center), a page goes without, and the app reads what it needs itself, as before.
type Facts = { burn?: { assembler: Address | null; pending: Address | null; until: number }; sweeperFee?: number; liveAuctions?: number; burnable?: number; factsAt?: number };
const FACTS_MS = 15_000;
const FACTS_KEEP = 10 * 60_000;
let factsMemo: { got: number; v: Facts } | null = null;
let factsRead: Promise<void> | null = null;
async function pageFacts(env: Env, url: URL, ctx: ExecutionContext): Promise<Facts | null> {
  if (factsMemo && Date.now() - factsMemo.got < FACTS_MS) return factsMemo.v;
  const key = new Request(`${url.origin}/page-facts/v2`);
  if (!factsRead) {
    factsRead = readFacts(env, url, ctx)
      .then((v) => {
        factsMemo = { got: Date.now(), v };
        return caches.default.put(key, Response.json(v, { headers: { 'cache-control': `public, max-age=${FACTS_KEEP / 1000}` } }));
      })
      .catch((e) => console.warn('[facts]', safeError(e)))
      .finally(() => (factsRead = null));
    ctx.waitUntil(factsRead);
  }
  if (factsMemo && Date.now() - factsMemo.got < FACTS_KEEP) return factsMemo.v;
  const hit = await caches.default.match(key);
  return hit ? hit.json<Facts>().catch(() => null) : null;
}
async function readFacts(env: Env, url: URL, ctx: ExecutionContext): Promise<Facts> {
  const factsAt = Date.now();
  const [burn, sweeperFee, counts] = await Promise.all([
    burnState(env).catch(() => undefined),
    sweeperFeeOf(env).catch(() => undefined),
    unionIndex(env, url, ctx).then(countsOf).catch(() => undefined),
  ]);
  return { ...(burn ? { burn } : {}), ...(sweeperFee !== undefined ? { sweeperFee } : {}), ...(counts ? { ...counts, factsAt } : {}) };
}
/// From the index, counted once per read of it: auctions open for bids (Batch.State.Auction, the clock not run out),
/// and full unions counting down to their hour to convert or in it (Phase Countdown or Burnable), which the site bar
/// names: a page with any reads the union list for that bar.
function countsOf(v: Index): { liveAuctions: number; burnable: number } {
  if (!v.counts) {
    const n = (x: unknown) => Number(x && typeof x === 'object' ? (x as { $n: string }).$n : x);
    const now = Date.now() / 1000;
    const { unions } = JSON.parse(v.body) as { unions: { summary: { state: unknown; phase: unknown; highBid: unknown; auctionEnd: unknown } }[] };
    v.counts = {
      liveAuctions: unions.filter(({ summary: s }) => n(s.state) === 3 && !(n(s.highBid) > 0 && now >= n(s.auctionEnd))).length,
      burnable: unions.filter(({ summary: s }) => n(s.state) === 1 && (n(s.phase) === 2 || n(s.phase) === 3)).length,
    };
  }
  return v.counts;
}
/// The burn contract once it's on (it can never change after), else what's proposed: read once a minute until then.
const burnKept = shared<NonNullable<Facts['burn']>>((b) => (b.assembler ? Infinity : 60_000));
function burnState(env: Env): Promise<NonNullable<Facts['burn']>> {
  const c = client(env);
  const read = (functionName: 'assembler' | 'pendingAssembler' | 'pendingUntil') => c.readContract({ address: env.FACTORY as Address, abi: factoryAbi, functionName });
  const zero = (a: unknown) => /^0x0{40}$/i.test(String(a));
  // A failed read throws (the page then goes without), never reads as "not on".
  return burnKept(undefined, () =>
    read('assembler').then(async (assembler) => {
      if (!zero(assembler)) return { assembler: assembler as Address, pending: null, until: 0 };
      const [pending, until] = await Promise.all([read('pendingAssembler'), read('pendingUntil')]);
      return { assembler: null, pending: zero(pending) ? null : (pending as Address), until: Number(until) };
    }),
  );
}
/// The Sweeper's fee on each buy, a few minutes old at most (the buy reads it again before it sends).
const feeKept = shared<number>(() => 5 * 60_000);
function sweeperFeeOf(env: Env): Promise<number | undefined> {
  if (!publicConfig(env).sweeper) return Promise.resolve(undefined);
  return feeKept(undefined, () => client(env).readContract({ address: env.SWEEPER, abi: sweeperAbi, functionName: 'feeBps' }).then(Number));
}

/// What a Credit's card shows, from the edition's packed traits and score table.
async function creditFacts(env: Env, url: URL, id: number): Promise<CreditFacts> {
  const [table, sc] = await Promise.all([load(env.ASSETS, url.origin), loadScores(env.ASSETS, url.origin)]);
  const t = table[id - 1] ?? 0;
  const mine = sc[id - 1] ?? 0;
  let above = 0;
  for (let i = 0; i < sc.length; i++) if (sc[i] > mine) above++;
  return {
    palette: t & 15,
    print: ['Registered', 'Nudge', 'Slip', 'Skew', 'Drift', 'Loose'][(t >> 4) & 7] ?? '–',
    weight: ['even', 'lean', 'sparse', 'extreme'][(t >> 7) & 3],
    eights: (t >> 9) & 31,
    score: mine ? mine / 10 : null,
    rank: mine ? above + 1 : null,
    of: sc.length,
  };
}


/// What a link card needs from a Credit Union: only what never changes, its name and its rule. Kept for good.
type UnionFacts = { name: string; filter: Filter; allowlistSize: number };
async function readParty(env: Env, batch: Address, url?: URL, ctx?: ExecutionContext): Promise<UnionFacts> {
  const key = url && new Request(`${url.origin}/union-facts/v1/${batch.toLowerCase()}`);
  const hit = key && (await caches.default.match(key));
  if (hit) return fromJson(await hit.text()) as UnionFacts;
  const s = (await client(env).readContract({ address: batch, abi: batchAbi, functionName: 'summary' })) as unknown as {
    name: string;
    filter: Filter;
    allowlistSize: bigint;
  };
  // names are the creator's; cards and tags show at most 64 characters
  const facts = { name: [...s.name].slice(0, 64).join(''), filter: s.filter, allowlistSize: Number(s.allowlistSize) };
  if (key) ctx?.waitUntil(caches.default.put(key, new Response(toJson(facts), { headers: { 'cache-control': 'public, max-age=31536000, immutable' } })));
  return facts;
}

/// Every Credit Union, newest first, with its summary (Batch.summary, bigints as { "$n": "…" }) and slots, read by the
/// ChainBook for the whole site. Fresh for INDEX_MS in this isolate and this data center (the colo cache), then read
/// again behind the response while a copy up to INDEX_KEEP old goes out; `fresh` (after the reader's own transaction)
/// asks the ChainBook for a read made after this call. Without the ChainBook (or with it unreachable), this data
/// center reads the chain itself.
type Index = { at: number; body: string; one?: Map<string, string>; counts?: { liveAuctions: number; burnable: number } };
let indexMemo: { got: number; v: Index } | null = null;
const indexRead = shared<Index>();
async function unionIndex(env: Env, url: URL, ctx: ExecutionContext, fresh = false): Promise<Index> {
  if (!fresh && indexMemo && Date.now() - indexMemo.got < INDEX_MS) return indexMemo.v;
  const key = new Request(`${url.origin}/unions.json/v3`);
  if (!fresh) {
    // This data center's copy, when another isolate here read one since: `x-got` is when that isolate read it.
    const hit = await caches.default.match(key);
    const got = Number(hit?.headers.get('x-got')), at = Number(hit?.headers.get('x-read-at'));
    if (hit && got && at && (!indexMemo || got > indexMemo.got)) indexMemo = { got, v: indexMemo?.v.at === at ? indexMemo.v : { at, body: await hit.text() } };
    if (indexMemo && Date.now() - indexMemo.got < INDEX_MS) return indexMemo.v;
  }
  const read = async (): Promise<Index> => {
    let v: Index;
    const book = chainBook(env);
    try {
      if (!book) throw new Error('no ChainBook');
      v = await book.unions(fresh ? 0 : BOOK_MS);
    } catch (e) {
      if (book) console.warn('[chain] index read here', safeError(e));
      v = { at: Date.now(), body: await readUnions(env) };
    }
    const got = Date.now();
    ctx.waitUntil(caches.default.put(key, new Response(v.body, { headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${INDEX_KEEP / 1000}`, 'x-read-at': String(v.at), 'x-got': String(got) } })));
    if (!indexMemo || indexMemo.v.at <= v.at) indexMemo = { got, v };
    return v;
  };
  if (fresh) return read();
  const p = indexRead(ctx, read);
  // A copy up to INDEX_KEEP old, this isolate's or this data center's, goes out at once; the read runs behind it.
  if (indexMemo && Date.now() - indexMemo.got < INDEX_KEEP) {
    void p.catch(() => {}); // shared keeps it going
    return indexMemo.v;
  }
  return p;
}
/// One union of the index as { at, union }: parsed once per index read, then a lookup.
function oneUnion(v: Index, addr: string): string {
  if (!v.one) {
    const { at, unions } = JSON.parse(v.body) as { at: number; unions: { address: string }[] };
    v.one = new Map(unions.map((u) => [u.address.toLowerCase(), JSON.stringify({ at, union: u })]));
  }
  return v.one.get(addr.toLowerCase()) ?? '{"at":0,"union":null}';
}

/// Every token batch ($BALANCE), newest first, as /balance reads it on each visit and every block after: each one's
/// summary and slots, and once it converted, what it converted into (TokenAdapter.conversionOf), its pocket, its
/// members in the order they joined with the rating each put in and whether they've been paid, and its total rating.
/// One read for everyone instead of ~300 calls a visit, kept like the union index: fresh for INDEX_MS in this isolate
/// and this data center, a copy up to INDEX_KEEP old going out while it's read again.
let tokenMemo: { got: number; v: Index } | null = null;
const tokenRead = shared<Index>();
async function tokenIndex(env: Env, url: URL, ctx: ExecutionContext, fresh = false): Promise<Index> {
  if (!fresh && tokenMemo && Date.now() - tokenMemo.got < INDEX_MS) return tokenMemo.v;
  const key = new Request(`${url.origin}/token-batches.json/v1`);
  if (!fresh) {
    const hit = await caches.default.match(key);
    const got = Number(hit?.headers.get('x-got')), at = Number(hit?.headers.get('x-read-at'));
    if (hit && got && at && (!tokenMemo || got > tokenMemo.got)) tokenMemo = { got, v: tokenMemo?.v.at === at ? tokenMemo.v : { at, body: await hit.text() } };
    if (tokenMemo && Date.now() - tokenMemo.got < INDEX_MS) return tokenMemo.v;
  }
  const read = async (): Promise<Index> => {
    const at = Date.now();
    const v = { at, body: toJson({ at: Math.floor(at / 1000), batches: await tokenList(env) }) };
    const got = Date.now();
    ctx.waitUntil(caches.default.put(key, new Response(v.body, { headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${INDEX_KEEP / 1000}`, 'x-read-at': String(v.at), 'x-got': String(got) } })));
    if (!tokenMemo || tokenMemo.v.at <= v.at) tokenMemo = { got, v };
    return v;
  };
  if (fresh) return read();
  const p = tokenRead(ctx, read);
  if (tokenMemo && Date.now() - tokenMemo.got < INDEX_KEEP) {
    void p.catch(() => {}); // shared keeps it going
    return tokenMemo.v;
  }
  return p;
}
/// A converted batch's payout as the adapter has it: conversionOf as read (statement id, amount, net, the two fees,
/// whether each fee is paid), its pocket, its members, the rating each put in and whether they've been paid.
type Payout = { of: readonly unknown[]; pocket: Address; members: readonly Address[]; put: bigint[]; claimed: boolean[]; total: bigint };
type TokenIndexed = Indexed & { payout?: Payout };
/// Each token batch's last good read in this isolate, by address. One converted with its fees and every member paid
/// never changes again (`done`) and isn't read again; any other whose read fails keeps its last good one.
const batchKept = new Map<string, { b: TokenIndexed; done: boolean }>();
async function tokenList(env: Env): Promise<TokenIndexed[]> {
  const factory = addrOrNull(env.TOKEN_FACTORY), adapter = addrOrNull(env.TOKEN_ADAPTER);
  if (!factory) return [];
  const c = client(env);
  type Got = { status: 'success' | 'failure'; result?: unknown };
  const all = (contracts: { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] }[], batchSize: number): Promise<Got[]> =>
    hasMulticall(env)
      ? (c.multicall({ contracts: contracts as never, allowFailure: true, multicallAddress: MULTICALL3, batchSize }) as Promise<Got[]>)
      : Promise.all(contracts.map((x) => c.readContract(x as never).then((result): Got => ({ status: 'success', result }), (): Got => ({ status: 'failure' }))));
  const addrs = (await c.readContract({ address: factory, abi: factoryAbi, functionName: 'batches', args: [0n, 10_000n] })) as readonly Address[];
  const todo = addrs.filter((a) => !batchKept.get(a.toLowerCase())?.done);
  // Summary and slots, and the adapter's side (nothing yet for a batch that hasn't converted). batchSize counts
  // calldata bytes: 1024 is about nine batches a call, each full one's slots ~350k gas.
  const per = adapter ? 5 : 2;
  const res = await all(
    todo.flatMap((a) => [
      { address: a, abi: batchAbi, functionName: 'summary' },
      { address: a, abi: batchAbi, functionName: 'slots' },
      ...(adapter
        ? [
            { address: adapter, abi: tokenAdapterAbi, functionName: 'conversionOf', args: [a] },
            { address: adapter, abi: tokenAdapterAbi, functionName: 'pocketOf', args: [a] },
            { address: adapter, abi: tokenAdapterAbi, functionName: 'membersOf', args: [a] },
          ]
        : []),
    ]),
    1024,
  );
  const read = new Map<string, TokenIndexed | null>();
  todo.forEach((address, i) => {
    const r = res.slice(i * per, (i + 1) * per);
    if (r.some((x) => x.status !== 'success')) return read.set(address.toLowerCase(), null);
    const [s, sl, of, pocket, members] = r.map((x) => x.result) as [{ statement: Address }, readonly [readonly bigint[], readonly Address[]], (readonly unknown[] | undefined), (Address | undefined), (readonly Address[] | undefined)];
    const b: TokenIndexed = { address, summary: s, ids: sl[0].map(Number), depositors: sl[1] };
    // Converted: its Statement went to the adapter, which paid tokens for it.
    if (adapter && of && s.statement.toLowerCase() === adapter.toLowerCase() && (of[1] as bigint) > 0n) b.payout = { of, pocket: pocket!, members: members ?? [], put: [], claimed: [], total: 0n };
    read.set(address.toLowerCase(), b);
  });
  // Each member's rating (with the batch's total) and whether they've been paid: 136 bytes a member, ~60 a call.
  const paying = [...read.values()].filter((b): b is TokenIndexed & { payout: Payout } => !!b?.payout);
  const mres = await all(
    paying.flatMap((b) =>
      b.payout.members.flatMap((m) => [
        { address: adapter!, abi: tokenAdapterAbi, functionName: 'ratingOf', args: [b.address, m] },
        { address: adapter!, abi: tokenAdapterAbi, functionName: 'claimed', args: [b.address, m] },
      ]),
    ),
    8_192,
  );
  let k = 0;
  for (const b of paying) {
    const p = b.payout;
    let failed = false;
    for (let j = 0; j < p.members.length; j++, k += 2) {
      const [r, cl] = [mres[k], mres[k + 1]];
      if (r.status !== 'success' || cl.status !== 'success') failed = true;
      const [mine, total] = (r.result ?? [0n, 0n]) as readonly [bigint, bigint];
      p.put.push(mine);
      p.claimed.push(cl.result === true);
      if (total > p.total) p.total = total;
    }
    if (failed) read.set(b.address.toLowerCase(), null);
  }
  const out = addrs.flatMap((address): TokenIndexed[] => {
    const a = address.toLowerCase(), kept = batchKept.get(a);
    if (kept?.done) return [kept.b];
    const b = read.get(a);
    if (!b) return kept ? [kept.b] : [];
    const p = b.payout;
    batchKept.set(a, { b, done: !!p && p.of[5] === true && p.of[6] === true && p.claimed.every(Boolean) });
    return [b];
  });
  // A batch with no good read, this time or before, would be missing from the page: then none of it is served, and
  // the page reads the chain itself.
  if (out.length < addrs.length) throw new Error(`${addrs.length - out.length} token batches could not be read`);
  return out;
}

/// Unions a plan opened, kept off the lists until they fill.
async function hiddenUnions(env: Env): Promise<Set<string>> {
  if (!env.PLANS) return new Set();
  return new Set(((await env.PLANS.get<string[]>('hidden', { type: 'json', cacheTtl: 60 })) ?? []).map((a) => a.toLowerCase()));
}

/// Every Credit for sale, cheapest listing each: FWA and CreditStrategy, then OpenSea's pages to the end.

/// The whole book read from scratch: FWA and the strategy, then every OpenSea listing page (the hourly rebuild).
async function readMarketRows(env: Env, url: URL, ctx: ExecutionContext): Promise<Row[]> {
  const credits = hasSweeper(env) ? env.CREDITS : MAINNET_CREDITS;
  const best = new Map<string, Row>();
  const add = (r: Row) => {
    const had = best.get(r[0]);
    if (!had || BigInt(r[1]) < BigInt(had[1])) best.set(r[0], r);
  };
  for (const e of (await extras(env, url, ctx)).extra) add([e.id, e.price, e.source, e.listingId ?? '', '', '', 0]);
  if (env.OPENSEA_API_KEY) {
    let next = '';
    for (let page = 0; page < 200; page++) {
      const pg = await bestPage(env.OPENSEA_API_KEY, env.OPENSEA_SLUG, credits, next);
      for (const l of pg.items) add([l.id, l.price, 'opensea', l.hash ?? '', l.protocol ?? '', l.seller ?? '', l.until ?? 0]);
      if (!pg.next) break;
      next = pg.next;
    }
  }
  return [...best.values()];
}
const book = (env: Env) => env.MARKET!.get(env.MARKET!.idFromName('credits'));

/// Each minute: keep the book's 10-second loop going (the feed and the chain, market.ts); every 5 minutes FWA and the
/// strategy; every hour (or when the book is empty or the loop fell behind) the whole book again.
async function keepMarket(env: Env, ctx: ExecutionContext) {
  if (!env.MARKET || !env.OPENSEA_API_KEY) return;
  const b = book(env);
  const st = await b.state();
  const url = new URL('https://creditunion.fun/market.json');
  const now = Math.floor(Date.now() / 1000);
  const credits = hasSweeper(env) ? env.CREDITS : MAINNET_CREDITS;
  if (!st.rows || Date.now() - st.built > 60 * 60_000 || now - st.cursor > 30 * 60) {
    if (!(await b.claim('rebuild', 10 * 60_000))) return; // one already running
    try {
      await b.replaceAll(await readMarketRows(env, url, ctx), now - 60);
      console.log('[market] rebuilt');
    } finally {
      await b.release('rebuild');
    }
    return;
  }
  await b.kick(); // the book's own 10-second loop reads the feed and the chain (market.ts)
  if (new Date().getUTCMinutes() % 2 === 0 && hasSweeper(env)) ctx.waitUntil(checkTop(env, url).catch((e) => console.warn('[market] top check failed', safeError(e))));
  if (new Date().getUTCMinutes() % 5 === 0) await b.setExtras((await extras(env, url, ctx)).extra.map((e) => [e.id, e.price, e.source, e.listingId ?? '', '', '', 0] as Row));
  // The $CC pile in between, every minute: its prices step up ~4% every few minutes, more than a quote allows.
  else if (ccOn(env)) await b.setPile((await heldByCC(env, url, ctx)).map((e) => [e.id, e.price, 'cc', '', '', '', 0] as Row));
}


/// The listings people see first (the 24 with the most rating per ETH and the 12 cheapest), checked with OpenSea every
/// other minute: one cancelled (which the event feed doesn't carry) leaves the book before anyone taps it, not when a
/// buy fails on it. The fill data read is cached 20 s, so a buy of these right after starts warm.
async function checkTop(env: Env, url: URL) {
  const { items } = JSON.parse(await book(env).snapshot()) as { items: string[][] };
  const sc = (await loadTable(env.ASSETS, url.origin)).score;
  const os = items.filter((r) => r[2] === 'opensea' && r[3] && r[4]);
  const per = (r: string[]) => (sc[Number(r[0]) - 1] ?? 0) / Number(BigInt(r[1]) / 1_000_000_000n || 1n);
  const value = [...os].sort((a, b) => per(b) - per(a)).slice(0, 24);
  const cheap = [...os].sort((a, b) => (BigInt(a[1]) < BigInt(b[1]) ? -1 : BigInt(a[1]) > BigInt(b[1]) ? 1 : 0)).slice(0, 12);
  const pick = [...new Map([...value, ...cheap].map((r) => [r[0], r])).values()];
  const dead: { id: string; hash: string }[] = [];
  const listings = pick.map((r) => ({ id: r[0], price: r[1], source: 'opensea', hash: r[3], protocol: r[4] }) as Listing);
  await quote({ key: env.OPENSEA_API_KEY!, sweeper: env.SWEEPER, listings, n: listings.length, origin: url.origin, onDead: (l) => l.hash && dead.push({ id: l.id, hash: l.hash }) }).catch(() => {});
  if (dead.length) {
    await book(env).dropOrders(dead);
    console.log('[market] dropped', dead.length, 'dead at the top');
  }
}

/// What 1 BALANCE costs now, in ETH, by each way in: the cheapest Statement for sale per rating point (OpenSea, no
/// fee), and the 80 listed Credits with the most rating per ETH (what the Sweeper takes, fee in). null where there
/// is nothing to price.
async function balanceQuote(env: Env, url: URL): Promise<{ stmt: number | null; cred: number | null }> {
  let stmt: number | null = null, cred: number | null = null;
  if (env.OPENSEA_API_KEY) {
    const statements = await statementsOf(env).catch(() => null);
    const items = statements ? await statementsForSale(env.OPENSEA_API_KEY, statements, client(env) as never).catch(() => []) : [];
    for (const x of items) {
      if (!x.rating) continue;
      const v = Number(BigInt(x.price)) / 1e18 / x.rating;
      if (stmt === null || v < stmt) stmt = v;
    }
  }
  if (env.MARKET) {
    const { items } = JSON.parse(await book(env).snapshot()) as { items: string[][] };
    const sc = (await loadTable(env.ASSETS, url.origin)).score;
    const rows = items
      .filter((r) => r[2] !== 'opensea' || (r[3] && r[4])) // an OpenSea row without its order can't be bought
      .map((r) => ({ price: BigInt(r[1]), score: sc[Number(r[0]) - 1] ?? 0 }))
      .filter((r) => r.score > 0 && r.price > 0n)
      .sort((a, b) => b.score / Number(b.price / 1_000_000_000n || 1n) - a.score / Number(a.price / 1_000_000_000n || 1n))
      .slice(0, 80);
    if (rows.length === 80) {
      const bps = BigInt((await sweeperFeeOf(env).catch(() => undefined)) ?? 200);
      const sum = rows.reduce((t, r) => t + r.price, 0n);
      const rating = Math.floor(rows.reduce((t, r) => t + r.score, 0) / 10_000);
      cred = Number(sum + (sum * bps) / 10_000n) / 1e18 / rating;
    }
  }
  return { stmt, cred };
}

/// The hourly record: [unix seconds, ETH per BALANCE via a Statement, via 80 Credits][], newest last, in KV.
const BALANCE_KEY = 'balance-history';
const BALANCE_POINTS = 2400; // 100 days of hours
type BalancePoint = [number, number | null, number | null];
async function balanceHistory(env: Env): Promise<BalancePoint[]> {
  const raw = await keptGet(env, BALANCE_KEY);
  try {
    return raw ? (JSON.parse(raw) as BalancePoint[]) : [];
  } catch {
    return [];
  }
}
async function recordBalance(env: Env) {
  if (!env.PLANS) return;
  const url = new URL('https://creditunion.fun/');
  const q = await balanceQuote(env, url);
  if (q.stmt === null && q.cred === null) return;
  const points = (await env.PLANS.get(BALANCE_KEY).catch(() => null).then((r) => (r ? (JSON.parse(r) as BalancePoint[]) : [])));
  points.push([Math.floor(Date.now() / 1000), q.stmt, q.cred]);
  await env.PLANS.put(BALANCE_KEY, JSON.stringify(points.slice(-BALANCE_POINTS)));
}

/// ETH in USD: Coinbase's spot price, else Chainlink's ETH/USD feed on mainnet (Coinbase's API has gone stale before).
async function ethUsd(env: Env): Promise<number> {
  const coinbase = async () => {
    const r = (await (await fetch('https://api.coinbase.com/v2/prices/ETH-USD/spot', { signal: AbortSignal.timeout(5_000) })).json()) as { data?: { amount?: string } };
    const usd = Number(r.data?.amount);
    if (!(usd > 0)) throw new Error('no rate');
    return usd;
  };
  const chainlink = async () => {
    const [, answer] = (await mainClient(env).readContract({ address: ETH_USD_FEED, abi: FEED_ABI, functionName: 'latestRoundData' })) as readonly [bigint, bigint, bigint, bigint, bigint];
    return Number(answer) / 1e8;
  };
  const usd = await coinbase().catch(chainlink);
  if (!(usd > 0)) throw new Error('no rate');
  return usd;
}

/// $BALANCE's price in its pool, read from the PoolManager's Swap logs (the price after each swap is its
/// sqrtPriceX96): each minute's last swap is that minute's point, [minute, ETH per BALANCE, USD at that minute's ETH
/// price]. A point a minute for two days, then one an hour. The cron brings it up to date each minute, in KV; a read
/// that finds it over 3 minutes old (the cron failing, or a local dev server, which runs none) brings it up to date
/// behind its answer.
const priceKey = (id: Hex) => `balance-price/${id}`; // a record per pool, should Buy and Sell ever move to another
const SWAP_TOPIC: Hex = '0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f'; // Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)
const PRICE_FROM = 26_241_566; // mainnet: the block the auction's ETH and BALANCE went into the pool, its first trades
type PricePoint = [number, number, number];
type PriceRecord = { block: number; at: number; points: PricePoint[] };
/// The pool Buy and Sell use (balanceConfig): its id, as the PoolManager names it in its logs.
function balancePoolId(env: Env): Hex | null {
  const b = balanceConfig(env);
  return b ? keccak256(encodeAbiParameters(parseAbiParameters('address, address, uint24, int24, address'), [ETH, b.token, b.pool.fee, b.pool.tickSpacing, b.pool.hooks])) : null;
}
/// ETH per BALANCE at a sqrtPriceX96 (ETH is the pool's currency0; both have 18 decimals).
const ethPer = (sqrtPriceX96: bigint) => 1 / (Number(sqrtPriceX96) / 2 ** 96) ** 2;
const sig = (v: number) => Number(v.toPrecision(6));
/// The pool's swaps in blocks [from, to] into `byMinute`, each minute's last as its point, priced at `usd` per ETH:
/// 2,000 blocks a call (a busy hour is ~4 swaps a block).
async function swapMinutes(c: ReturnType<typeof client>, id: Hex, from: number, to: number | 'latest', usd: number, byMinute: Map<number, PricePoint>) {
  const stamps = new Map<number, number>();
  for (let a = from; to === 'latest' ? a === from : a <= to; a += 2_000) {
    const b = to === 'latest' ? 'latest' : toHex(Math.min(to, a + 1_999));
    const logs = (await c.request({ method: 'eth_getLogs', params: [{ address: POOL_MANAGER, topics: [SWAP_TOPIC, id], fromBlock: toHex(a), toBlock: b }] } as never)) as { data: Hex; blockNumber: Hex; blockTimestamp?: Hex }[];
    for (const l of logs) {
      const block = Number(l.blockNumber);
      // Most RPCs say each log's block time; for one that doesn't, the block is read once.
      let t = l.blockTimestamp ? Number(l.blockTimestamp) : stamps.get(block);
      if (t === undefined) stamps.set(block, (t = Number((await c.getBlock({ blockNumber: BigInt(block) })).timestamp)));
      const eth = ethPer(BigInt(`0x${l.data.slice(2 + 128, 2 + 192)}`));
      const minute = t - (t % 60);
      byMinute.set(minute, [minute, sig(eth), sig(eth * usd)]);
    }
  }
}
async function recordPrice(env: Env) {
  const id = balancePoolId(env);
  if (!env.PLANS || !id) return;
  const c = client(env);
  const head = Number(await c.getBlockNumber());
  const raw = await env.PLANS.get(priceKey(id)).catch(() => null);
  const rec: PriceRecord = raw ? (JSON.parse(raw) as PriceRecord) : { block: (env.CHAIN_ID === '1' ? PRICE_FROM : head - 7_200) - 1, at: 0, points: [] };
  if (head <= rec.block) return;
  const usd = await ethUsd(env); // none this minute: the next run reads these blocks again
  const byMinute = new Map(rec.points.map((p) => [p[0], p]));
  // 20,000 blocks a run: a long gap catches up over a few minutes.
  const until = Math.min(head, rec.block + 20_000);
  await swapMinutes(c, id, rec.block + 1, until, usd, byMinute);
  // Two days a minute at a time, then each hour's last minute.
  const cut = Math.floor(Date.now() / 1000) - 2 * 86_400;
  const hours = new Map<number, PricePoint>();
  const points: PricePoint[] = [];
  for (const p of [...byMinute.values()].sort((a, b) => a[0] - b[0])) (p[0] < cut ? hours.set(p[0] - (p[0] % 3600), p) : points.push(p));
  await env.PLANS.put(priceKey(id), JSON.stringify({ block: until, at: Date.now(), points: [...hours.values(), ...points] } satisfies PriceRecord));
}
const priceCatchUp = shared<void>(() => 30_000); // at most every 30 s per isolate
/// ETH in USD as the chart prices now: read once a minute per isolate.
const ethUsdKept = shared<number>(() => 60_000);
/// The token's supply in whole BALANCE, split three ways: released (all of it less what the token still holds back),
/// in Statements (the rating of every Statement not handed in to the token), and in Credits (what's left).
async function supplyParts(env: Env) {
  const token = balanceConfig(env)?.token;
  const statements = addrOrNull(env.STATEMENTS) ?? (await statementsOf(env));
  if (!token || !statements) throw new Error('no BALANCE here');
  const c = client(env);
  const tokAbi = parseAbi(['function totalSupply() view returns (uint256)', 'function unreleasedSupply() view returns (uint256)']);
  const stAbi = parseAbi(['function supply() view returns (uint256)', 'function ownerOf(uint256) view returns (address)', 'function creditScoreOf(uint256) view returns (uint256)']);
  const [total, unreleased, n] = await Promise.all([
    c.readContract({ address: token, abi: tokAbi, functionName: 'totalSupply' }),
    c.readContract({ address: token, abi: tokAbi, functionName: 'unreleasedSupply' }),
    c.readContract({ address: statements, abi: stAbi, functionName: 'supply' }),
  ]);
  const ids = Array.from({ length: Number(n) }, (_, i) => BigInt(i + 1));
  const owners = await c.multicall({ contracts: ids.map((id) => ({ address: statements, abi: stAbi, functionName: 'ownerOf', args: [id] }) as const), allowFailure: true, multicallAddress: MULTICALL3, batchSize: 1024 });
  const standing = ids.filter((_, i) => owners[i].status === 'success' && String(owners[i].result).toLowerCase() !== token.toLowerCase());
  const scores = await c.multicall({ contracts: standing.map((id) => ({ address: statements, abi: stAbi, functionName: 'creditScoreOf', args: [id] }) as const), allowFailure: true, multicallAddress: MULTICALL3, batchSize: 1024 });
  // A Statement's score is in ten-thousandths of a point.
  const inStatements = scores.reduce((a, r) => a + (r.status === 'success' ? Number(r.result) / 10_000 : 0), 0);
  const all = Number(total / 10n ** 18n), released = Number((total - unreleased) / 10n ** 18n);
  // Credits left: the edition less the 80 each Statement burned.
  return { at: Date.now(), total: all, credits: Math.max(0, Math.round(all - released - inStatements)), statements: Math.round(inStatements), balance: released, standing: standing.length, made: Number(n), creditsLeft: SUPPLY - 80 * Number(n) };
}
/// $BALANCE's supply, for its market cap: read once an hour per isolate.
const supplyKept = shared<number>(() => 3_600_000);
/// The chart's data: the record and the swaps since its last block (so the line runs to the latest trade), cut to
/// each range history has reached (1H a point a minute, 1D every 5, 1W every hour, All in at most 300), each [unix
/// seconds, USD]; the price now (the last swap's, at ETH's price now) and the supply.
async function priceChart(env: Env, ctx: ExecutionContext) {
  const id = balancePoolId(env);
  const token = balanceConfig(env)?.token ?? null;
  const raw = env.PLANS && id ? await env.PLANS.get(priceKey(id), { cacheTtl: 60 }) : null;
  const rec = raw ? (JSON.parse(raw) as PriceRecord) : null;
  if (id && (!rec || Date.now() - rec.at > 180_000)) {
    const p = priceCatchUp(ctx, () => recordPrice(env));
    if (rec) ctx.waitUntil(p.catch(() => {}));
    else await p.catch(() => {}); // the first read of all waits for it
  }
  const kept = rec ?? (env.PLANS && id ? (JSON.parse((await env.PLANS.get(priceKey(id))) ?? 'null') as PriceRecord | null) : null);
  const c = client(env);
  const usd = await ethUsdKept(ctx, () => ethUsd(env)).catch(() => 0);
  // The swaps since, in one log read to the latest block: an hour's worth at most (past that the record is catching
  // up), reckoned from the record's age at 12 s a block, so no block number is read first.
  const byMinute = new Map((kept?.points ?? []).map((p) => [p[0], p]));
  if (id && kept && usd) {
    const behind = Math.ceil((Date.now() - kept.at) / 12_000);
    await swapMinutes(c, id, kept.block + 1 + Math.max(0, behind - 300), 'latest', usd, byMinute).catch(() => {});
  }
  const all = [...byMinute.values()].sort((a, b) => a[0] - b[0]);
  const now = Math.floor(Date.now() / 1000);
  const every = (pts: PricePoint[], step: number) => {
    const out = new Map<number, [number, number]>();
    for (const p of pts) out.set(p[0] - (p[0] % step), [p[0], p[2]]);
    return [...out.values()];
  };
  const first = all[0]?.[0] ?? now;
  const span = now - first;
  const within = (s: number) => all.filter((p) => p[0] >= now - s);
  const ranges: Record<string, [number, number][]> = {};
  if (span > 3600) ranges['1H'] = every(within(3600), 60);
  if (span > 86_400) ranges['1D'] = every(within(86_400), 300);
  if (span > 7 * 86_400) ranges['1W'] = every(within(7 * 86_400), 3600);
  ranges.All = every(all, Math.max(60, Math.ceil(span / 300 / 60) * 60));
  const last = all[all.length - 1];
  const price = last && usd ? { eth: last[1], usd: sig(last[1] * usd) } : null;
  const supply = token ? await supplyKept(ctx, async () => Number((await c.readContract({ address: token, abi: parseAbi(['function totalSupply() view returns (uint256)']), functionName: 'totalSupply' })) / 10n ** 18n)).catch(() => null) : null;
  return { at: Date.now(), first, price, supply, ranges };
}

async function readUnions(env: Env): Promise<string> {
  return toJson({ at: Math.floor(Date.now() / 1000), unions: await unionList(env) });
}
/// One union as the index has it.
type Indexed = { address: Address; summary: unknown; ids: number[]; depositors: readonly Address[]; format?: number | null };
/// Every union's summary and slots. `kept`, the last good read by address: a union whose read fails this time keeps
/// its last good entry (a busy RPC never blanks a card), and with none it waits for the next read. When nothing
/// could be read at all, this throws rather than answer an empty list.
async function unionList(env: Env, kept?: Map<string, Indexed>): Promise<Indexed[]> {
  const c = client(env);
  const n = Number(await c.readContract({ address: env.FACTORY as Address, abi: factoryAbi, functionName: 'batchCount' }));
  const pages = await Promise.all(
    Array.from({ length: Math.ceil(n / 500) }, (_, k) =>
      c.readContract({ address: env.FACTORY as Address, abi: factoryAbi, functionName: 'batches', args: [BigInt(k * 500), 500n] }),
    ),
  );
  const addrs = pages.flat() as Address[];
  const contracts = addrs.flatMap((a) => [
    { address: a, abi: batchAbi, functionName: 'summary' } as const,
    { address: a, abi: batchAbi, functionName: 'slots' } as const,
  ]);
  // batchSize counts calldata bytes (4 a call here): 200 is 25 unions a call. A full union's slots cost ~350k gas to
  // read, so each call stays far under any RPC's eth_call gas cap however many unions there are.
  const res = hasMulticall(env)
    ? await c.multicall({ contracts, allowFailure: true, multicallAddress: MULTICALL3, batchSize: 200 })
    : await Promise.all(contracts.map((x) => c.readContract(x).then((result) => ({ status: 'success' as const, result }), () => ({ status: 'failure' as const, result: undefined }))));
  const hidden = await hiddenUnions(env);
  let failed = 0;
  const unions = addrs.flatMap((address, i): Indexed[] => {
    const [s, sl] = [res[2 * i], res[2 * i + 1]];
    if (s.status !== 'success' || sl.status !== 'success') {
      failed++;
      const k = kept?.get(address.toLowerCase());
      return k ? [k] : [];
    }
    const [ids, depositors] = sl.result as readonly [readonly bigint[], readonly Address[]];
    if (ids.length < 80 && hidden.has(address.toLowerCase())) return []; // a plan's union, still filling
    return [{ address, summary: s.result, ids: ids.map(Number), depositors }];
  });
  if (addrs.length && failed === addrs.length && !kept?.size) throw new Error('Credit Unions could not be read');
  // A full union waiting to burn carries its creator's format pick (UnionFormats; null for none), so its card draws
  // what it will burn in. A pick that can't be read keeps the last one read.
  const formats = addrOrNull(env.FORMATS);
  const full = formats ? unions.filter((u) => (u.summary as { state?: number }).state === 1) : [];
  if (formats && full.length) {
    const calls = full.map((u) => ({ address: formats, abi: unionFormatsAbi, functionName: 'pickOf', args: [u.address] }) as const);
    const picks = hasMulticall(env)
      ? await c.multicall({ contracts: calls, allowFailure: true, multicallAddress: MULTICALL3, batchSize: 1024 })
      : await Promise.all(calls.map((x) => c.readContract(x).then((result) => ({ status: 'success' as const, result }), () => ({ status: 'failure' as const, result: undefined }))));
    full.forEach((u, i) => {
      const r = picks[i];
      const pick = r.status === 'success' ? (r.result as readonly [boolean, number]) : null;
      u.format = pick ? (pick[0] ? Number(pick[1]) : null) : (kept?.get(u.address.toLowerCase())?.format ?? null);
    });
  }
  return unions;
}

// ---------------------------------------------------------------- the chain, read once for the site

/// How long this isolate and the colo cache keep the union index: under a block, so a bid or a deposit shows within
/// a poll.
const INDEX_MS = 2_000;
/// How long they keep the Activity feed: about a block.
const FEED_MS = 10_000;
/// Past those, this isolate's or this data center's copy goes out at once while a newer one is read behind the
/// response, up to this old: a page never waits on a read it can do without. A bid or a deposit then shows a poll
/// later at most; after a reader's own transaction (`fresh`) the index is read before answering, as before.
const INDEX_KEEP = 10_000;
const FEED_KEEP = 60_000;
/// How often the ChainBook looks for a new block while pages are asking; it reads the index and the feed again on
/// each one, so a page's read never waits on the chain.
const LOOP_MS = 2_000;
/// The oldest read the ChainBook hands out without reading again (a guard in case its loop falls behind).
const BOOK_MS = 15_000;
/// The site's one ChainBook, placed in eastern North America (near the RPC and most visitors) when first made.
const chainBook = (env: Env) => (env.CHAIN ? env.CHAIN.get(env.CHAIN.idFromName('chain'), { locationHint: 'enam' }) : null);

/// The chain as every page reads it, read by one object for the whole site: the union index (every union's summary
/// and slots) and the Activity feed. The colo cache is per data center, so without this each of them reads the chain
/// for the same things; and a union page polls the index rather than the chain, so watching costs no RPC however
/// many watch. A read older than its caller allows is redone, one at a time (callers waiting share it); a failed read
/// keeps the last good one.
export class ChainBook extends DurableObject<Env> {
  private index: { at: number; body: string } | null = null;
  private kept = new Map<string, Indexed>();
  private indexing: Promise<void> | null = null;
  private feed: { at: number; body: string } | null = null;
  private parts: { recent: string; bids: string } | null = null; // the feed's small parts (feedParts), read with it
  private feeding: Promise<void> | null = null;
  private asked = 0; // when a page last asked: the loop runs while that's recent
  private head = -1n; // the newest block the loop has read the index and the feed at

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS kept (k TEXT PRIMARY KEY, v TEXT)`);
    // A restart (every deploy) hands out the last index and feed while its first reads run, rather than every page
    // waiting on a full read of the chain.
    this.index = this.saved('index');
    this.feed = this.saved('feed');
    if (this.feed) this.parts = feedParts(JSON.parse(this.feed.body) as Activity[]);
  }
  /// The last index or feed, kept in this object's storage when read; only a recent one (an object idle for long
  /// reads before answering, as before).
  private saved(k: 'index' | 'feed'): { at: number; body: string } | null {
    const row = this.ctx.storage.sql.exec(`SELECT v FROM kept WHERE k = ?`, `last:${k}`).toArray()[0];
    if (!row) return null;
    const v = String(row.v), cut = v.indexOf(':'), at = Number(v.slice(0, cut));
    return Date.now() - at < 10 * 60_000 ? { at, body: v.slice(cut + 1) } : null;
  }
  private save(k: 'index' | 'feed', v: { at: number; body: string }) {
    // A row holds 2 MB; past that (or failing) a restart reads before answering, as before. Never fails the read.
    try {
      if (v.body.length < 1_800_000) this.ctx.storage.sql.exec(`INSERT INTO kept (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, `last:${k}`, `${v.at}:${v.body}`);
    } catch (e) {
      console.warn('[chain] not saved', k, safeError(e));
    }
  }

  /// Keep the loop going while pages ask (it stops five minutes after the last ask, and the next ask starts it).
  private async wake() {
    this.asked = Date.now();
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + LOOP_MS);
  }
  /// Every LOOP_MS: a new block (or a read going stale) reads the index and the feed again, one read for every page.
  async alarm() {
    try {
      const head = await client(this.env).getBlockNumber();
      if (head !== this.head || Date.now() - (this.index?.at ?? 0) > 12_000) {
        this.head = head;
        this.indexing ??= this.readIndex().finally(() => (this.indexing = null));
        this.feeding ??= this.readFeed().finally(() => (this.feeding = null));
        await Promise.allSettled([this.indexing, this.feeding]);
      }
    } catch (e) {
      console.warn('[chain] loop', safeError(e));
    } finally {
      if (Date.now() - this.asked < 5 * 60_000) await this.ctx.storage.setAlarm(Date.now() + LOOP_MS);
    }
  }

  /// The union index as /unions.json serves it, read at most `maxMs` before this call (0: after it). `at` is when
  /// that read began.
  async unions(maxMs: number): Promise<{ at: number; body: string }> {
    await this.wake();
    const asked = Date.now();
    // Too old for this caller: read again. One that can take the last copy (maxMs > 0) gets it at once while the
    // read runs, so a slow chain never holds a page up; only a caller after its own transaction (0) waits for it.
    if (this.index && maxMs > 0 && asked - this.index.at > maxMs) {
      this.indexing ??= this.readIndex().finally(() => (this.indexing = null));
      this.indexing.catch(() => {});
      return this.index;
    }
    while (!this.index || asked - this.index.at > maxMs) {
      this.indexing ??= this.readIndex().finally(() => (this.indexing = null));
      try {
        await this.indexing;
      } catch (e) {
        if (!this.index) throw e;
        break; // the last good read
      }
    }
    return this.index!;
  }
  private async readIndex() {
    const at = Date.now();
    const unions = await unionList(this.env, this.kept);
    this.kept = new Map(unions.map((u) => [u.address.toLowerCase(), u]));
    this.index = { at, body: toJson({ at: Math.floor(at / 1000), unions }) };
    this.save('index', this.index);
  }

  /// Every Activity row as a JSON array (newest first, plans' unions left out until they fill), read at most `maxMs`
  /// before this call (for a page, the last read while a newer one runs).
  async activity(maxMs: number, part: FeedPart = 'all'): Promise<{ at: number; body: string }> {
    await this.wake();
    const asked = Date.now();
    const pick = () => (part === 'all' || !this.parts ? this.feed! : { at: this.feed!.at, body: this.parts[part] });
    // Too old for this caller: read again. A page (BOOK_MS) gets the last copy at once while the read runs, as with
    // the index; only a caller looking for a bid it was just told of (/bids, a few seconds) waits for it.
    if (this.feed && maxMs >= BOOK_MS && asked - this.feed.at > maxMs) {
      this.feeding ??= this.readFeed().finally(() => (this.feeding = null));
      this.feeding.catch(() => {});
      return pick();
    }
    while (!this.feed || asked - this.feed.at > maxMs) {
      this.feeding ??= this.readFeed().finally(() => (this.feeding = null));
      try {
        await this.feeding;
      } catch (e) {
        if (!this.feed) throw e;
        break;
      }
    }
    return pick();
  }
  private async readFeed() {
    const at = Date.now();
    const items = await activityItems(this.env, this.store(), `activity-state/${this.env.FACTORY.toLowerCase()}`);
    this.feed = { at, body: JSON.stringify(items) };
    this.parts = feedParts(items);
    this.save('feed', this.feed);
  }

  /// A union's fitting listings (scanFor), scanned at most once per `maxMs` for the whole site, whoever asks. A scan up
  /// to STALE_MS old is handed out while the next one runs behind it, so a Buy tab never waits on a scan it can do
  /// without (buying prices each listing again anyway). Finished scans are also saved in this object's storage, so a
  /// restart hands out the last one rather than making the next viewer wait on a fresh scan.
  private scans = new Map<string, { at: number; p: Promise<Listing[]>; done: boolean }>();
  private rescans = new Set<string>();
  async listings(batch: Address, extra: Extra[], maxMs: number, deep?: string[] | null): Promise<Listing[]> {
    setSpareKey(this.env.OPENSEA_API_KEY_2);
    const k = batch.toLowerCase();
    let hit = this.scans.get(k);
    if (!hit) {
      const row = this.ctx.storage.sql.exec(`SELECT v FROM kept WHERE k = ?`, `scan:${k}`).toArray()[0];
      if (row) {
        try {
          const { at, ls } = JSON.parse(String(row.v)) as { at: number; ls: Listing[] };
          hit = { at, p: Promise.resolve(ls), done: true };
          this.scans.set(k, hit);
        } catch {}
      }
    }
    const age = hit ? Date.now() - hit.at : Infinity;
    if (hit && age <= maxMs) return hit.p;
    const keep = (at: number, ls: Listing[]) => {
      this.scans.set(k, { at, p: Promise.resolve(ls), done: true });
      this.ctx.storage.sql.exec(`INSERT INTO kept (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, `scan:${k}`, JSON.stringify({ at, ls }));
    };
    if (hit?.done && age <= STALE_MS) {
      if (!this.rescans.has(k)) {
        this.rescans.add(k);
        const at = Date.now();
        void scanFor(this.env, batch, { extra }, deep)
          .then((ls) => keep(at, ls))
          .catch((e) => console.warn('[scan]', safeError(e)))
          .finally(() => this.rescans.delete(k));
      }
      return hit.p;
    }
    for (const [x, v] of this.scans) if (Date.now() - v.at > STALE_MS) this.scans.delete(x);
    const at = Date.now();
    const entry = { at, p: scanFor(this.env, batch, { extra }, deep), done: false };
    this.scans.set(k, entry);
    entry.p.then(
      (ls) => {
        entry.done = true;
        if (this.scans.get(k) === entry) keep(at, ls);
      },
      () => this.scans.get(k) === entry && this.scans.delete(k),
    );
    return entry.p;
  }

  /// Where the feed's scan state lives (activity.ts keeps it in a Cache): this object's storage, so a restart reads
  /// on from where it stopped instead of rescanning.
  private store(): Cache {
    const sql = this.ctx.storage.sql;
    const k = (r: RequestInfo | URL) => (typeof r === 'string' ? r : r instanceof URL ? r.href : r.url);
    return {
      match: async (r: RequestInfo | URL) => {
        const row = sql.exec(`SELECT v FROM kept WHERE k = ?`, k(r)).toArray()[0];
        return row ? new Response(String(row.v)) : undefined;
      },
      put: async (r: RequestInfo | URL, res: Response) => {
        const v = await res.text();
        // A row holds 2 MB; past that the state stays in memory only (a restart rescans).
        if (v.length < 1_800_000) sql.exec(`INSERT INTO kept (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, k(r), v);
      },
    } as unknown as Cache;
  }
}

/// A rule as the matcher's Rules, to pick the card's wall.
const rulesOf = (f: Filter) => ({
  palettes: f.palettes, prints: f.prints, weights: f.weights, eights: f.eights,
  paidFrom: Number(f.paidFrom), paidTo: Number(f.paidTo), idFrom: Number(f.idFrom), idTo: Number(f.idTo),
  minScore: f.minScore, maxScore: f.maxScore, bitsFrom: f.bitsFrom, bitsTo: f.bitsTo,
});

/// Whether rating rules are checked against LiveRatings: for a union, the table it opened with (fixed for good); with
/// none, the factory's table now (what a union opened now would use). The original table is env.RATINGS.
const unionTables = new Map<string, ReturnType<typeof shared<boolean>>>();
const factoryTable = shared<boolean>(() => 60_000);
async function liveTable(env: Env, union?: Address): Promise<boolean> {
  const original = (env.RATINGS ?? '').toLowerCase();
  const isLive = (a: unknown) => !!original && String(a).toLowerCase() !== original;
  if (union) {
    const k = union.toLowerCase();
    let table = unionTables.get(k);
    if (!table) unionTables.set(k, (table = shared<boolean>(() => Infinity)));
    return table(undefined, () => client(env).readContract({ address: union, abi: [{ type: 'function', name: 'ratings', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] }], functionName: 'ratings' }).then(isLive)).catch(() => false);
  }
  return factoryTable(undefined, () => client(env).readContract({ address: env.FACTORY as Address, abi: factoryAbi, functionName: 'ratings' }).then(isLive)).catch(() => false);
}

/// Every Credit the rules let in, in Credit order.
async function admitted(env: Env, url: URL, rules: Rules): Promise<number[]> {
  const [t, ok] = await Promise.all([load(env.ASSETS, url.origin), predicate(env.ASSETS, url.origin, rules)]);
  const out: number[] = [];
  for (let id = 1; id <= t.length; id++) if (ok(id)) out.push(id);
  return out;
}

const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11'; // same address on every chain
/// A fresh local anvil chain (31337) has no Multicall3: reads there go one by one.
const hasMulticall = (env: Env) => env.CHAIN_ID !== '31337';

/// Link cards draw each Credit exactly as its contract does (print.ts): its seed and payment second, for every id
/// in one multicall, so a full sheet costs one subrequest. null where a Credit has no seed or the read failed; the
/// card then falls back to wall.bin. `real`: the mainnet edition (made-up sample cards) on any network.
async function printsFor(env: Env, ids: number[], real = false): Promise<(Rect[] | null)[]> {
  const want = ids.filter((id) => inSupply(id));
  if (!want.length) return ids.map(() => null);
  const main = real && env.CHAIN_ID !== '1';
  const address = main ? MAINNET_CREDITS : env.CREDITS;
  try {
    const res = await (main ? mainClient(env) : client(env)).multicall({
      contracts: want.flatMap((id) => [
        { address, abi: creditsAbi, functionName: 'seedOf', args: [BigInt(id)] } as const,
        { address, abi: creditsAbi, functionName: 'timestampOf', args: [BigInt(id)] } as const,
      ]),
      allowFailure: true,
      multicallAddress: MULTICALL3,
    });
    const byId = new Map<number, Promise<Rect[] | null>>();
    want.forEach((id, i) => {
      const seed = res[2 * i], ts = res[2 * i + 1];
      const ok = seed.status === 'success' && ts.status === 'success' && !/^0x0+$/.test(String(seed.result));
      byId.set(id, ok ? printOf(hexToBytes(seed.result as Hex), Number(ts.result)) : Promise.resolve(null));
    });
    return await Promise.all(ids.map((id) => byId.get(id) ?? null));
  } catch {
    return ids.map(() => null);
  }
}

/// /og/party/<address>.png and /og/sample/<kind>.png. A union's card never changes (name and rule are fixed), so
/// it's cached a day. Cached by path plus the `v` design version only, so made-up query strings can't force a redraw.
async function linkCard(req: Request, env: Env, url: URL, ctx: ExecutionContext, kind: string, key: string): Promise<Response> {
  const cache = caches.default;
  const v = url.searchParams.get('v') ?? '';
  const cacheKey = `${url.origin}${url.pathname.toLowerCase()}${/^\d{1,3}$/.test(v) ? `?v=${v}` : ''}`;
  const hit = await cache.match(cacheKey);
  if (hit) return hit;
  // Another data center's drawing, kept in KV the same day.
  const kvKey = `og:${cacheKey.slice(url.origin.length)}`;
  const kept = await keptPng(env, kvKey);
  if (kept) {
    const res = new Response(kept, { headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' } });
    ctx.waitUntil(cache.put(cacheKey, res.clone()));
    return res;
  }
  const generic = () => env.ASSETS.fetch(new Request(new URL('/og/party.png', url)));
  if (await limited(env.RL_MISC, req)) return generic();
  let u: UnionCard | null = null;
  try {
    if (kind === 'sample') {
      const x = sample(key);
      if (x) u = { name: x.name, ids: await admitted(env, url, x.rules) };
    } else if (/^0x[0-9a-fA-F]{40}$/.test(key) && (await isBatch(env, url, key.toLowerCase() as Address))) {
      const p = await readParty(env, key as Address, url, ctx);
      u = { name: p.name, ids: await admitted(env, url, { ...rulesOf(p.filter), live: await liveTable(env, key as Address) }) };
    }
  } catch {
    u = null;
  }
  if (!u) return generic();
  const body = await drawUnion(env.ASSETS, url.origin, u);
  const res = new Response(body, { headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' } });
  ctx.waitUntil(Promise.all([cache.put(cacheKey, res.clone()), keptPut(env, kvKey, body, 86400)]));
  return res;
}

/// Read-only proxy. Only the methods the app uses, and eth_call only to our contracts, so the paid key
/// cannot be borrowed for anything else.
async function rpc(req: Request, env: Env, url: URL, ctx: ExecutionContext): Promise<Response> {
  if (req.method !== 'POST') return text('POST only', 405);
  if (!sameSite(req)) return text('forbidden', 403);
  if ((req.headers.get('content-type') ?? '').split(';')[0].trim() !== 'application/json') return text('json only', 415);
  if (Number(req.headers.get('content-length') ?? 0) > MAX_RPC_BODY) return text('too large', 413);
  if (await limited(env.RL_RPC, req)) return text('slow down', 429);

  const body = await readBody(req, MAX_RPC_BODY);
  if (body === null) return text('too large', 413);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return text('bad json', 400);
  }
  const calls = Array.isArray(parsed) ? parsed : [parsed];
  if (calls.length === 0 || calls.length > MAX_RPC_BATCH) return text('bad batch', 400);
  // Every call in a batch counts against the limit, not just the request (one was charged above).
  if (await limited(env.RL_RPC, req, calls.length - 1)) return text('slow down', 429);

  // The token the adapter converts into is readable as soon as the adapter is named (balances, its launch gate), not
  // only once BALANCE_TOKEN is set.
  const adapterToken = await tokenOf(env, ctx);
  const allowed = new Set([env.CREDITS, addrOrNull(env.STATEMENTS), env.FACTORY, env.SWEEPER, addrOrNull(env.FORMATS), addrOrNull(env.TOKEN_FACTORY), addrOrNull(env.TOKEN_ADAPTER), addrOrNull(env.TOKEN_FORMATS), tokenSweeper(env), adapterToken, addrOrNull(env.CC_CORE), addrOrNull(env.INSTANT_VAULT), addrOrNull(env.BARS_EDITION), addrOrNull(env.BAR_ROUTER), addrOrNull(env.BAR_BUYER), ...swapTargets(env), ...(localRpc(env) ? [SEAPORT_ADDR] : [])].map((a) => a?.toLowerCase()).filter(Boolean));
  const clean: { jsonrpc: string; id: unknown; method: string; params: unknown[] }[] = [];
  // Targets outside `allowed`, by the call that first names each. They are checked together below (Credits' art
  // contract once, each batch address once, in parallel), not one call at a time.
  const others = new Map<string, number>();
  let refused: Response | null = null; // the first malformed call's answer, once the calls before it are cleared
  for (const c of calls) {
    refused = checkCall(c);
    if (refused) break;
  }
  function checkCall(c: unknown): Response | null {
    if (!c || typeof c !== 'object') return text('bad call', 400);
    const { id, method, params } = c as { id?: unknown; method?: unknown; params?: unknown };
    if (typeof method !== 'string' || !RPC_METHODS.has(method)) return text('method not allowed', 403);
    // Params are rebuilt, not forwarded: no state overrides, gas/value fields, archive block tags or full
    // transaction bodies ride along on the paid key.
    const p = Array.isArray(params) ? params : [];
    let out: unknown[];
    if (method === 'eth_call') {
      const call = (p[0] ?? {}) as { to?: string; data?: string; from?: string; value?: string };
      const to = String(call.to ?? '').toLowerCase();
      const data = String(call.data ?? '0x');
      if (!/^0x[0-9a-f]{40}$/.test(to) || !/^0x([0-9a-fA-F]{2})*$/.test(data) || data.length > 2 + 2 * MAX_CALL_BYTES) return text('bad call', 400);
      if (!allowed.has(to) && !others.has(to)) others.set(to, clean.length);
      // `from` rides along (only as an address): simulating a write needs the real sender, or msg.sender is 0x0.
      const from = String(call.from ?? '').toLowerCase();
      // and `value` (a hex quantity), so a bid simulates with the ETH it carries.
      const value = String(call.value ?? '');
      out = [{ to, data, ...(/^0x[0-9a-f]{40}$/.test(from) ? { from } : {}), ...(/^0x[0-9a-fA-F]{1,32}$/.test(value) ? { value } : {}) }, 'latest'];
    } else if (method === 'eth_getBlockByNumber') {
      const tag = p[0] === 'latest' || p[0] === 'pending' || p[0] === 'safe' || p[0] === 'finalized' ? p[0] : 'latest';
      out = [tag, false];
    } else if (method === 'eth_getTransactionReceipt' || method === 'eth_getTransactionByHash') {
      if (!/^0x[0-9a-fA-F]{64}$/.test(String(p[0] ?? ''))) return text('bad hash', 400);
      out = [String(p[0]).toLowerCase()];
    } else if (method === 'eth_getBalance') {
      if (!/^0x[0-9a-fA-F]{40}$/.test(String(p[0] ?? ''))) return text('bad address', 400);
      out = [String(p[0]).toLowerCase(), 'latest'];
    } else {
      out = [];
    }
    clean.push({ jsonrpc: '2.0', id: id ?? null, method, params: out });
    return null;
  }
  // eth_call only to our contracts: Credits, the factory, the Sweeper, UnionFormats, Credits' art contract, the
  // factory's burn contract (a picture's spots), the Statements it mints into (a burned union's format), or a batch
  // the factory made. Every target named before the first malformed call must pass, as when checked in order.
  if (others.size) {
    const [art, adapter, statements, token] = await Promise.all([artOf(env, undefined, undefined, ctx), assemblerOf(env, ctx), statementsOf(env, ctx), tokenOf(env, ctx)]);
    const rest = [...others.keys()].filter((to) => to !== art && to !== adapter && to !== statements?.toLowerCase() && to !== token?.toLowerCase());
    const ok = await Promise.all(rest.map((to) => isBatch(env, url, to as Address)));
    if (ok.some((x) => !x)) return text('target not allowed', 403);
  }
  if (refused) return refused;
  const payload = JSON.stringify(Array.isArray(parsed) ? clean : clean[0]);
  const post = async (to: string) => {
    try {
      const r = await fetch(to, { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload, signal: AbortSignal.timeout(rpcTimeout(env, 6_000)) });
      return { status: r.status, body: await r.text() };
    } catch {
      return null; // down, or slower than a page should wait
    }
  };
  // Refused, down, slow, or over its limit, which a batch can also say inside a 200 (each call answering 429).
  const failed = (u: Awaited<ReturnType<typeof post>>) => !u || [401, 403, 429].includes(u.status) || u.status >= 500 || /"code"\s*:\s*(429|-32005)\b/.test(u.body);
  // The paid key failing: the public node answers instead, so pages and pre-send simulations keep working, and for
  // a few seconds this isolate asks the public node first rather than piling onto a key that's over its limit.
  let upstream: Awaited<ReturnType<typeof post>>;
  if (!hasFallback(env)) upstream = await post(rpcUrl(env));
  else if (Date.now() < rpcCooling) {
    upstream = await post(env.FALLBACK_RPC);
    if (failed(upstream)) upstream = await post(rpcUrl(env));
  } else {
    upstream = await post(rpcUrl(env));
    if (failed(upstream)) {
      rpcCooling = Date.now() + 5_000;
      upstream = await post(env.FALLBACK_RPC);
    }
  }
  if (!upstream) return text('upstream unavailable', 502);
  return new Response(upstream.body, {
    status: upstream.status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}
/// Until when this isolate sends /rpc to the public node first (the paid key just failed).
let rpcCooling = 0;

/// Listings that fit a party and would land in it, cheapest first. The scan (list pages, trait and liveness
/// checks) is the expensive part and the same for everyone, so it is cached briefly and shared while in flight.
const hasSweeper = (env: Env) => !!env.SWEEPER && !/^0x0+$/.test(env.SWEEPER);
const tokenSweeper = (env: Env) => addrOrNull(env.TOKEN_SWEEPER);
/// The $CC engine's sale, when it's a source here: set only once SWEEPER and TOKEN_SWEEPER both have the $CC source
/// (sweepEvery, buyEvery), so every Buy can take its pile's Credits like any other listing.
const ccOn = (env: Env) => !!addrOrNull(env.CC_CORE);
/// Core's controller, read at most every 10 minutes per isolate (a failed read is tried again next time).
let ccSeller: { at: number; p: Promise<Address | null> } | null = null;
const ccOf = async (env: Env) => {
  const core = addrOrNull(env.CC_CORE);
  if (!core) return null;
  if (!ccSeller || Date.now() - ccSeller.at > 600_000)
    ccSeller = { at: Date.now(), p: mainClient(env).readContract({ address: core, abi: ccCoreAbi, functionName: 'controller' }).then((a) => addrOrNull(a as string), () => null) };
  const controller = await ccSeller.p;
  if (!controller) ccSeller = null;
  return controller ? { controller, core } : null;
};
const ccAbi = parseAbi(['function creditSaleOn() view returns (bool)', 'function creditPrice(uint256 id) view returns (uint256)']);
const ccCoreAbi = parseAbi(['function pilePage(uint256 startAfter, uint256 n) view returns (uint256[])', 'function controller() view returns (address)']);
/// Room on a $CC price: it falls slowly through each Credit's 4-hour sale window but its floor steps up ~4% every few
/// minutes while their bid climbs (measured 10-20), so a quote is honoured up to 5% above what was shown and the buy
/// sends that much; the engine charges its price at that moment and refunds the rest.
const CC_ROOM_BPS = 500n;
/// The Sweeper that deposits into `batch`: the token factory's for a token union, the first one otherwise.
async function sweeperFor(env: Env, batch: Address): Promise<Address> {
  const t = addrOrNull(env.TOKEN_FACTORY), sw = tokenSweeper(env);
  if (t && sw && (await client(env).readContract({ address: t, abi: factoryAbi, functionName: 'isBatch', args: [batch] }).catch(() => false))) return sw;
  return env.SWEEPER;
}
/// Chainlink's ETH/USD price feed on mainnet (8 decimals).
const ETH_USD_FEED = '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419' as Address;
const FEED_ABI = parseAbi(['function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)']);
const addrOrNull = (a?: string) => (a && /^0x[0-9a-fA-F]{40}$/.test(a) && !/^0x0+$/.test(a) ? (a as Address) : null);
/// Mainnet reads (FWA). ENS_RPC when set; publicnode otherwise, which (unlike drpc's free tier) honours an eth_call's
/// gas price, needed to price FWA's randomness fee.
const mainClient = (env: Env) =>
  createPublicClient({
    chain: mainnet,
    transport: env.ENS_RPC ? http(env.ENS_RPC, { timeout: 8_000 }) : env.CHAIN_ID === '1' ? rpcTransport(env) : http('https://ethereum-rpc.publicnode.com', { timeout: 8_000 }),
  });

type Fake = { id: string; price: string; source: 'fwa' | 'strategy' | 'opensea' };
/// A price for exactly these listings, ready for the Sweeper: OpenSea's as signed Seaport orders (the Sweeper as
/// fulfiller), FWA's and CreditStrategy's each re-read now and sent by id and price. Gone ones drop out.
async function quoteListings(env: Env, url: URL, listings: Listing[], sweeper: Address = env.SWEEPER) {
  // FWA and strategy listings need no signed fill: read each again now, and send it with its price to the Sweeper.
  const main = mainClient(env);
  const confirmed = async (source: 'fwa' | 'strategy') =>
    (
      await Promise.all(
        listings
          .filter((l) => l.source === source)
          .map(async (l) =>
            (await (source === 'fwa'
              ? confirmListing(main, env.FWA_MARKET as Address, env.CREDITS, { id: l.id, price: l.price, listingId: l.listingId! })
              : confirmStrategy(main, env.STRATEGY as Address, l)
            ).catch(() => false))
              ? l
              : null,
          ),
      )
    ).filter((l): l is Listing => !!l);
  // The $CC pile's: priced again now, kept while within CC_ROOM_BPS of what the page showed (the buy sends that room).
  const cc = await ccOf(env);
  const ccPicked = listings.filter((l) => l.source === 'cc');
  const ccLive = cc && ccPicked.length
    ? (
        await Promise.all(
          ccPicked.map(async (l) => {
            const now = (await main.readContract({ address: cc.controller, abi: ccAbi, functionName: 'creditPrice', args: [BigInt(l.id)] }).catch(() => 0n)) as bigint;
            return now > 0n && now <= (BigInt(l.price) * (10_000n + CC_ROOM_BPS)) / 10_000n ? { id: l.id, price: now.toString() } : null;
          }),
        )
      ).filter((l): l is { id: string; price: string } => !!l)
    : [];
  const [fwaLive, strategyLive] = await Promise.all([confirmed('fwa'), confirmed('strategy')]);
  const osPicked = listings.filter((l) => l.source === 'opensea');
  let os = { orders: [] as unknown[], ids: [] as string[], prices: [] as string[], total: '0', expires: null as number | null };
  if (osPicked.length) {
    const dead: { id: string; hash: string }[] = [];
    try {
      os = await quote({ key: env.OPENSEA_API_KEY!, sweeper, listings: osPicked, n: osPicked.length, origin: url.origin, onDead: (l) => l.hash && dead.push({ id: l.id, hash: l.hash }) });
    } catch (e) {
      if (!fwaLive.length && !strategyLive.length && !ccLive.length) {
        if (dead.length && env.MARKET) await book(env).dropOrders(dead).catch(() => {});
        throw e; // with other listings still good, the quote is those
      }
    }
    // The book forgets what OpenSea just refused, so a sold Credit stops being offered the moment anyone tries it.
    if (dead.length && env.MARKET) await book(env).dropOrders(dead).catch(() => {});
  }
  if (!os.ids.length && !fwaLive.length && !strategyLive.length && !ccLive.length) throw Object.assign(new Error('Those listings just sold. Try again.'), { sold: true });
  const fwa = fwaLive.map((l) => ({ listingId: l.listingId!, id: l.id, price: l.price }));
  const strategy = strategyLive.map((l) => ({ id: l.id, price: l.price }));
  const total = [...fwa, ...strategy, ...ccLive].reduce((a, l) => a + BigInt(l.price), BigInt(os.total));
  return { ...os, total: total.toString(), fwa, strategy, ...(ccLive.length ? { cc: ccLive } : {}) };
}

/// The marketplaces with any Credit listed right now (OpenSea whenever it's read), in the order the site shows them:
/// every Buy heading shows the same marks, whatever the first listings happen to be.
const sourcesOf = (env: Env, extra: { source: string }[]) => [...(env.OPENSEA_API_KEY ? ['opensea'] : []), ...['fwa', 'strategy', 'cc'].filter((s) => extra.some((e) => e.source === s))];

/// One page of OpenSea's cheapest listings, cached 15 s: every live grid reads its head again every 20 s, so any
/// number of people watching one costs OpenSea a call per page every 15 s.
async function bestPageCached(env: Env, url: URL, ctx: ExecutionContext, credits: Address, next: string, trait?: { traitType: string; value: string }) {
  const cache = caches.default;
  const key = new Request(`${url.origin}/opensea/best/v1/${credits.toLowerCase()}/${trait ? `${encodeURIComponent(trait.traitType)}/${encodeURIComponent(trait.value)}` : 'all'}?next=${encodeURIComponent(next)}`);
  const hit = await cache.match(key);
  if (hit) return hit.json<Awaited<ReturnType<typeof bestPage>>>();
  const pg = await bestPage(env.OPENSEA_API_KEY!, env.OPENSEA_SLUG, credits, next, trait);
  ctx.waitUntil(cache.put(key, Response.json(pg, { headers: { 'cache-control': 'public, max-age=15' } })));
  return pg;
}

/// Where a listing can be seen on its own marketplace. OpenSea's is the Credit's item page (mainnet's on testnets).
function listingUrl(env: Env, live: boolean, l: Pick<Listing, 'id' | 'source'>): string {
  if (l.source === 'strategy') return `https://www.nftstrategy.fun/strategies/${(addrOrNull(env.STRATEGY) ?? '').toLowerCase()}`;
  if (l.source === 'fwa') return 'https://fwa.fun';
  if (l.source === 'cc') return 'https://cc.artcoins.art';
  return `https://opensea.io/assets/ethereum/${(live ? env.CREDITS : MAINNET_CREDITS).toLowerCase()}/${l.id}`;
}
/// A trait as OpenSea's Credits metadata names it, so its listings can be asked for directly.
function openseaTrait(t: NonNullable<ReturnType<typeof parseTrait>>): { traitType: string; value: string } {
  if (t.kind === 'palette') return { traitType: 'Colors', value: t.name };
  if (t.kind === 'eights') return { traitType: 'Eights', value: ['None', 'One', 'Two', 'Three', 'Four', 'Five'][t.v - 1] };
  const cap = t.slug.charAt(0).toUpperCase() + t.slug.slice(1);
  return { traitType: t.kind === 'print' ? 'Print' : 'Weight', value: cap };
}

/// OpenSea pages (100 listings each) a range search reads, cheapest first, before it stops: past every listing
/// today, as a guard.
const RANGE_DEPTH = 150;

/// The most Credits one quote takes: the Printer buys 40 at a time; the site's own Buy sliders stop at 32.
const MAX_SWEEP = 40;
/// Listed Credits per page of /opensea/listed (before a trait filters them).
const LISTED_CHUNK = 60;
const offOpenSea = (env: Env) => !!(addrOrNull(env.FWA_MARKET) || addrOrNull(env.STRATEGY));
/// DEV_FAKE_LISTINGS, on localhost only: made-up listings to see both sources on the Buy tab without real ones.
function devFake(env: Env, url: URL): Fake[] | null {
  if (!env.DEV_FAKE_LISTINGS || !isDev(url)) return null;
  try {
    const list = JSON.parse(env.DEV_FAKE_LISTINGS) as Fake[];
    return Array.isArray(list) ? list.filter((f) => /^\d{1,6}$/.test(String(f.id)) && /^\d{1,30}$/.test(String(f.price))) : null;
  } catch {
    return null;
  }
}

/// Live mainnet listings off OpenSea, as extras for the scan: FWA's marketplace and CreditStrategy's holdings.
/// A failed read of either is no listings from it, never a failed Buy tab.
async function extras(env: Env, url: URL, ctx: ExecutionContext): Promise<{ extra: Extra[]; fakeOpenSea?: { id: string; price: string }[] }> {
  const fake = devFake(env, url);
  if (fake) {
    const os = fake.filter((f) => f.source === 'opensea').map((f) => ({ id: String(f.id), price: String(f.price) }));
    return {
      extra: fake
        .filter((f) => f.source !== 'opensea')
        .map((f, i) => ({ id: String(f.id), price: String(f.price), source: f.source as Extra['source'], listingId: f.source === 'fwa' ? String(900_000 + i) : undefined })),
      fakeOpenSea: os.length ? os : undefined, // none: the real OpenSea listings
    };
  }
  const [fwa, strategy, cc] = await Promise.all([fwaListings(env, url, ctx), heldByStrategy(env, url, ctx), heldByCC(env, url, ctx)]);
  return { extra: [...fwa, ...strategy, ...cc] };
}

async function fwaListings(env: Env, url: URL, ctx: ExecutionContext): Promise<Extra[]> {
  const market = addrOrNull(env.FWA_MARKET);
  if (!market) return [];
  const cache = caches.default;
  const key = new Request(`${url.origin}/fwa/listings/${market.toLowerCase()}`);
  const hit = await cache.match(key);
  const tag = (ls: FwaListing[]): Extra[] => ls.map((l) => ({ ...l, source: 'fwa' }));
  if (hit) return tag(await hit.json<FwaListing[]>());
  try {
    const live = await marketListings(mainClient(env), { market, collection: MAINNET_CREDITS, store: cacheStore(url.origin) });
    ctx.waitUntil(cache.put(key, Response.json(live, { headers: { 'cache-control': 'public, max-age=15' } }))); // as fresh as OpenSea's pages
    return tag(live);
  } catch (e) {
    console.warn('[fwa] listings unavailable', safeError(e));
    return [];
  }
}

/// The Credits the $CC engine's pile sells now, each at its price now: its pile in pages, then each price, 40 to a
/// multicall. Cached 15 s and shared while in flight like the strategy's; a read that fails serves the last good one,
/// up to an hour old (each buy prices its Credits again first). Nothing while its sale is off.
let ccRead: Promise<Extra[]> | null = null;
async function heldByCC(env: Env, url: URL, ctx: ExecutionContext): Promise<Extra[]> {
  const cc = await ccOf(env);
  if (!cc) return [];
  const cache = caches.default;
  const key = new Request(`${url.origin}/cc/listings/${cc.controller.toLowerCase()}`);
  const lastGood = new Request(`${url.origin}/cc/listings-last/${cc.controller.toLowerCase()}`);
  const hit = await cache.match(key);
  if (hit) return hit.json<Extra[]>();
  if (!ccRead) {
    ccRead = (async () => {
      const main = mainClient(env);
      if (!(await main.readContract({ address: cc.controller, abi: ccAbi, functionName: 'creditSaleOn' }))) return [];
      const pile: bigint[] = [];
      for (let after = 0n; pile.length < 2000; ) {
        const page = (await main.readContract({ address: cc.core, abi: ccCoreAbi, functionName: 'pilePage', args: [after, 200n] })) as readonly bigint[];
        pile.push(...page);
        if (page.length < 200) break;
        after = page[page.length - 1];
      }
      const out: Extra[] = [];
      for (let i = 0; i < pile.length; i += 40) {
        const part = pile.slice(i, i + 40);
        const got = await main.multicall({ contracts: part.map((id) => ({ address: cc.controller, abi: ccAbi, functionName: 'creditPrice', args: [id] }) as const), allowFailure: true });
        got.forEach((r, k) => r.status === 'success' && (r.result as bigint) > 0n && out.push({ id: String(part[k]), price: String(r.result), source: 'cc' }));
      }
      return out;
    })()
      .then((out) => {
        ctx.waitUntil(cache.put(key, Response.json(out, { headers: { 'cache-control': 'public, max-age=15' } })));
        ctx.waitUntil(cache.put(lastGood, Response.json(out, { headers: { 'cache-control': 'public, max-age=3600' } })));
        return out;
      })
      .catch(async (e) => {
        console.warn('[cc] pile unavailable', safeError(e));
        return (await cache.match(lastGood))?.json<Extra[]>() ?? [];
      })
      .finally(() => {
        ccRead = null;
      });
    ctx.waitUntil(ccRead.catch(() => {}));
  }
  return ccRead;
}

/// The Credits CreditStrategy has for sale. Reading them is 13 heavy eth_calls, so the result is cached 15 s (as
/// fresh as OpenSea's pages) and shared while in flight; a Credit sold since is dropped when it is quoted. A read that fails everywhere
/// serves the last good one, up to an hour old: each buy re-reads its Credits on-chain first.
let strategyRead: Promise<Extra[]> | null = null;
async function heldByStrategy(env: Env, url: URL, ctx: ExecutionContext): Promise<Extra[]> {
  const strategy = addrOrNull(env.STRATEGY);
  if (!strategy) return [];
  const cache = caches.default;
  const key = new Request(`${url.origin}/strategy/listings/${strategy.toLowerCase()}`);
  const lastGood = new Request(`${url.origin}/strategy/listings-last/${strategy.toLowerCase()}`);
  const hit = await cache.match(key);
  if (hit) return hit.json<Extra[]>();
  if (!strategyRead) {
    strategyRead = readStrategy(env, strategy)
      .then((ls) => {
        const out = ls.map((l): Extra => ({ ...l, source: 'strategy' }));
        ctx.waitUntil(cache.put(key, Response.json(out, { headers: { 'cache-control': 'public, max-age=15' } })));
        ctx.waitUntil(cache.put(lastGood, Response.json(out, { headers: { 'cache-control': 'public, max-age=3600' } })));
        return out;
      })
      .catch(async (e) => {
        console.warn('[strategy] listings unavailable', safeError(e));
        return (await cache.match(lastGood))?.json<Extra[]>() ?? [];
      })
      .finally(() => {
        strategyRead = null;
      });
    // Shared while in flight: waitUntil keeps it going if this request's visitor leaves (see shared).
    ctx.waitUntil(strategyRead.catch(() => {}));
  }
  return strategyRead;
}

/// The strategy's scan (creation code run in an eth_call, 50M gas each) through our RPC first, then public ones:
/// some providers refuse that kind of call ("Transaction creation failed") while serving every ordinary read.
async function readStrategy(env: Env, strategy: Address) {
  const urls = [...new Set([env.FALLBACK_RPC, 'https://ethereum-rpc.publicnode.com', 'https://eth.drpc.org'].filter((u): u is string => !!u))];
  const clients = [mainClient(env), ...urls.map((u) => createPublicClient({ chain: mainnet, transport: http(u, { timeout: 20_000 }) }))];
  let last: unknown;
  for (const c of clients) {
    try {
      return await strategyListings(c, { strategy, supply: SUPPLY });
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

/// Testnet preview of `fitting`: mainnet listings that pass the party's rules as the edition knows them.
/// Layouts: a Credit fits if its palette has a painted slot, or any slot is open.
async function previewFitting(env: Env, url: URL, ctx: ExecutionContext, batch: Address) {
  const cache = caches.default;
  const key = new Request(`${url.origin}/opensea/preview/${batch}`);
  const hit = await cache.match(key);
  if (hit) return hit.json<Awaited<ReturnType<typeof scan>>>();
  let s: { filter: Record<string, bigint | number>; allowlistSize: bigint };
  try {
    s = (await client(env).readContract({ address: batch, abi: batchAbi, functionName: 'summary' })) as typeof s;
  } catch (e) {
    throw new Error(`party unreadable: ${safeError(e)}`);
  }
  const f = s.filter;
  const layout = [BigInt(f.layout0), BigInt(f.layout1)];
  let palettes = Number(f.palettes);
  const narrowed = { eights: Number(f.eights), prints: Number(f.prints), weights: Number(f.weights) };
  if (layout[0] || layout[1]) {
    // With no open slot, a Credit fits only if some painted slot takes its value of the painted trait.
    const slots = Array.from({ length: 80 }, (_, i) => Number((layout[i < 64 ? 0 : 1] >> BigInt(4 * (i < 64 ? i : i - 64))) & 15n));
    if (!slots.includes(0)) {
      const u: { palettes?: number; eights?: number; prints?: number; weights?: number } = {};
      for (const v of new Set(slots)) for (const [k, bits] of Object.entries(ruleFor(Number(f.layoutTrait ?? 0), v))) u[k as keyof typeof u] = (u[k as keyof typeof u] ?? 0) | bits!;
      if (u.palettes !== undefined) palettes = palettes ? palettes & u.palettes : u.palettes;
      for (const k of ['eights', 'prints', 'weights'] as const) if (u[k] !== undefined) narrowed[k] = narrowed[k] ? narrowed[k] & u[k]! : u[k]!;
    }
  }
  const ok = await predicate(env.ASSETS, url.origin, {
    palettes,
    prints: narrowed.prints,
    weights: narrowed.weights,
    eights: narrowed.eights,
    idFrom: Number(f.idFrom),
    idTo: Number(f.idTo),
    minScore: Number(f.minScore),
    maxScore: Number(f.maxScore),
    paidFrom: Number(f.paidFrom),
    paidTo: Number(f.paidTo),
    bitsFrom: Number(f.bitsFrom ?? 0), // present once the contracts with the Bits rule are live
    bitsTo: Number(f.bitsTo ?? 0),
  });
  // A named list lives in the party itself; test Credit numbers are the edition's, so ask it directly.
  const listed = Number(s.allowlistSize) > 0;
  const inList = (id: bigint) => (listed ? client(env).readContract({ address: batch, abi: batchAbi, functionName: 'allowed', args: [id] }) : Promise.resolve(true));
  const main = createPublicClient({ transport: http(env.ENS_RPC || 'https://eth.drpc.org', { timeout: 8_000 }) });
  // A painted sheet: book each listing against the slots still free, as Batch.canTake would, by the Credit's
  // real (edition) value of the painted trait, since this testnet sheet can't read mainnet Credits.
  let book: ((ids: bigint[]) => boolean[]) | null = null;
  if (layout[0] || layout[1]) {
    const trait = Number(f.layoutTrait ?? 0);
    const slots = new Array(16).fill(0);
    let any = 0;
    for (let i = 0; i < 80; i++) {
      const v = Number((layout[i < 64 ? 0 : 1] >> BigInt(4 * (i < 64 ? i : i - 64))) & 15n);
      if (v) slots[v]++;
      else any++;
    }
    const c = client(env);
    const [ids] = (await c.readContract({ address: batch, abi: batchAbi, functionName: 'slots' })) as readonly [readonly bigint[], readonly Address[]];
    const keys = (await Promise.all(ids.map((id) => c.readContract({ address: batch, abi: batchAbi, functionName: 'keyOf', args: [id] })))) as number[];
    const have0 = new Array(16).fill(0);
    for (const k of keys) have0[Number(k)]++;
    const spill0 = have0.reduce((n, h, p) => n + Math.max(0, h - slots[p]), 0);
    const table = await load(env.ASSETS, url.origin);
    book = (xs) => {
      const have = [...have0];
      let spill = spill0;
      return xs.map((id) => {
        const p = keyOf(trait, table[Number(id) - 1] ?? 0);
        if (have[p] >= slots[p]) {
          if (spill >= any) return false;
          spill++;
        }
        have[p]++;
        return true;
      });
    };
  }
  const more = await extras(env, url, ctx);
  const listings = await scan({
    key: env.OPENSEA_API_KEY,
    slug: env.OPENSEA_SLUG,
    credits: MAINNET_CREDITS,
    ...more,
    max: 40,
    take: async (ids) => {
      const pass = await Promise.all(ids.map(async (id) => ok(Number(id)) && (await inList(id))));
      if (!book) return pass;
      const fit = book(ids.filter((_, i) => pass[i]));
      let j = 0;
      return pass.map((p) => p && fit[j++]);
    },
    live: (ls) => liveListings(main, MAINNET_CREDITS, ls),
    hasCode: (a) => main.getCode({ address: a }).then((code) => !!code && code !== '0x' && !/^0xef0100[0-9a-f]{40}$/i.test(code)), // an EIP-7702 wallet is a person's
  });
  ctx.waitUntil(cache.put(key, Response.json(listings, { headers: { 'cache-control': 'public, max-age=60' } })));
  return listings;
}

/// Which OpenSea listings are live (the seller holds the Credit and still has the listing's operator approved): every
/// listing's two reads in one Multicall3 call, where there is one.
async function liveListings(c: ReturnType<typeof client>, credits: Address, ls: { id: bigint; seller: Address; operator: Address }[]): Promise<boolean[]> {
  const reads = ls.flatMap((l) => [
    { address: credits, abi: creditsAbi, functionName: 'ownerOf', args: [l.id] } as const,
    { address: credits, abi: creditsAbi, functionName: 'isApprovedForAll', args: [l.seller, l.operator] } as const,
  ]);
  const res = await c.multicall({ contracts: reads, allowFailure: true, multicallAddress: MULTICALL3, batchSize: 64_000 });
  return ls.map((l, i) => {
    const [owner, approved] = [res[2 * i], res[2 * i + 1]];
    return owner.status === 'success' && approved.status === 'success' && String(owner.result).toLowerCase() === l.seller.toLowerCase() && approved.result === true;
  });
}

/// Whether an address holds code, kept a day: a listing that pays a contract could revert a whole sweep, and sellers
/// and fee recipients repeat across listings and scans. A wallet delegated under EIP-7702 (its code is just 0xef0100
/// and the delegate's address) is a person's account, and takes ETH like one: only real contracts are kept out.
const codes = new Map<string, { at: number; p: Promise<boolean> }>();
function hasCodeAt(env: Env, a: Address): Promise<boolean> {
  const k = a.toLowerCase(), hit = codes.get(k);
  if (hit && Date.now() - hit.at < 86_400_000) return hit.p;
  if (codes.size > 20_000) codes.clear();
  const p = client(env).getCode({ address: a }).then((code) => !!code && code !== '0x' && !/^0xef0100[0-9a-f]{40}$/i.test(code));
  codes.set(k, { at: Date.now(), p });
  p.catch(() => codes.get(k)?.p === p && codes.delete(k)); // a failed read is asked again
  return p;
}

/// Listings that fit a union, cheapest first. The scan (OpenSea's pages, FWA and the strategy, liveness checks) is the
/// costly part and the same for everyone: the ChainBook runs it once per union for the whole site (SCAN_MS), and the
/// colo keeps it 10 s. `fresh` (a quote about to be bought): the union's canTake is asked now rather than taken from
/// the last few seconds.
async function fitting(env: Env, url: URL, ctx: ExecutionContext, batch: Address, fresh = false) {
  const cache = caches.default;
  const scanKey = new Request(`${url.origin}/opensea/scan/${batch}`);
  let listings = await cache.match(scanKey).then((r) => r?.json<Awaited<ReturnType<typeof scan>>>());
  if (!listings && inflight.has(batch)) listings = await inflight.get(batch)!;
  if (!listings) {
    const book = chainBook(env);
    const p = Promise.all([shopExtras(env, url, ctx), deepCandidates(env, url, ctx, batch).catch(() => null)]).then(async ([more, deep]) => {
      if (book && !more.fakeOpenSea) {
        try {
          return await book.listings(batch, more.extra, SCAN_MS, deep);
        } catch (e) {
          console.warn('[scan] read here', safeError(e));
        }
      }
      return scanFor(env, batch, more, deep);
    });
    // waitUntil keeps this request's context (and so the scan's I/O) alive even if the client goes away.
    inflight.set(batch, p);
    ctx.waitUntil(p.finally(() => inflight.delete(batch)).catch(() => {}));
    listings = await p;
    ctx.waitUntil(cache.put(scanKey, Response.json(listings, { headers: { 'cache-control': 'public, max-age=10' } })));
  }
  // A Credit the market book has seen leave the market since the scan (sold, moved: its loop reads both every ~10 s)
  // drops out now, not at the next scan: a listing shown is one a buy can still fill.
  const live = await liveBook(env, url, ctx);
  if (live) listings = listings.filter((l) => live.ids.has(l.id));
  // Slots: on a layout party two listings of one palette can fight over one slot, so the party replays its
  // deposit rule over the whole bundle, in price order, and only the ones that would land are kept. Kept a minute
  // per set of listings and the union's Credits as the index has them (a deposit or a leave asks again), for
  // everyone watching the Buy tab; 5 s without the index; a quote asks now.
  if (listings.length) {
    const held = await unionIndex(env, url, ctx)
      .then((v) => (JSON.parse(oneUnion(v, batch)) as { union: { ids: number[] } | null }).union?.ids ?? null)
      .catch(() => null);
    const takeKey = new Request(`${url.origin}/opensea/take/${batch}/${idsKey(listings.map((l) => l.id))}${held ? `/${idsKey(held)}` : ''}`);
    let ok = fresh ? null : await cache.match(takeKey).then((r) => (r ? r.json<boolean[]>() : null));
    if (!ok) {
      try {
        ok = [...((await client(env).readContract({ address: batch, abi: batchAbi, functionName: 'canTake', args: [listings.map((l) => BigInt(l.id))] })) as readonly boolean[])];
        ctx.waitUntil(cache.put(takeKey, Response.json(ok, { headers: { 'cache-control': `public, max-age=${held ? 60 : 5}` } })));
      } catch {}
    }
    if (ok) listings = listings.filter((_, i) => ok[i]);
  }
  return listings;
}
/// The market book while it's current (its loop touches it every ~10 s), with the set of Credits it has for sale.
async function liveBook(env: Env, url: URL, ctx: ExecutionContext): Promise<{ at: number; rows: Row[]; ids: Set<string> } | null> {
  if (!hasSweeper(env) || !env.MARKET) return null;
  const bk = await marketBook(env, url, ctx).catch(() => null);
  if (!bk?.rows.length || Date.now() - bk.at > 2 * 60_000) return null;
  bk.ids ??= new Set(bk.rows.map((r) => r[0]));
  return bk as { at: number; rows: Row[]; ids: Set<string> };
}
/// FWA's and CreditStrategy's listings for a scan, from the market book (it reads both every 5 minutes and drops a
/// Credit within seconds of it moving): no chain read per Buy tab. Without a current book, read now, as before. Buying
/// reads each of them on-chain again before it sends.
async function shopExtras(env: Env, url: URL, ctx: ExecutionContext): Promise<{ extra: Extra[]; fakeOpenSea?: { id: string; price: string }[] }> {
  const bk = devFake(env, url) ? null : await liveBook(env, url, ctx);
  if (!bk) return extras(env, url, ctx);
  const extra: Extra[] = [];
  for (const r of bk.rows) if (r[2] === 'fwa' || r[2] === 'strategy' || r[2] === 'cc') extra.push({ id: r[0], price: r[1], source: r[2], ...(r[3] ? { listingId: r[3] } : {}) });
  return { extra };
}
/// How long the ChainBook keeps a union's scan: a minute. Between scans, what sold drops out (liveBook) and what the
/// union can no longer take drops out (canTake above); a new listing waits for the next scan.
const SCAN_MS = 60_000;
/// How old a scan can be and still be handed out (while a new one runs): the Buy tab shows it at once, and a buy
/// prices every listing again before it sends.
const STALE_MS = 30 * 60_000;
/// The scan itself (opensea.ts), with this union's canTake and the chain's liveness checks; `deep`, a narrow union's
/// Credits for sale (deepCandidates), is read through once OpenSea's cheapest pages come up short.
async function scanFor(env: Env, batch: Address, more: { extra: Extra[]; fakeOpenSea?: { id: string; price: string }[] }, deep?: readonly string[] | null) {
  const c = client(env);
  const admits = await admitsOf(env, batch);
  return scan({
    key: env.OPENSEA_API_KEY,
    slug: env.OPENSEA_SLUG,
    credits: env.CREDITS,
    ...more,
    deep: deep?.length && env.OPENSEA_API_KEY ? (seen, need) => deepOrders(env, deep, seen, need) : undefined,
    admits: admits ? (id) => admits(Number(id)) : undefined,
    max: 40,
    take: (ids) => c.readContract({ address: batch, abi: batchAbi, functionName: 'canTake', args: [ids] }),
    live: (ls) =>
      hasMulticall(env)
        ? liveListings(c, env.CREDITS, ls)
        : Promise.all(
            ls.map(({ id, seller, operator }) =>
              Promise.all([
                c.readContract({ address: env.CREDITS, abi: creditsAbi, functionName: 'ownerOf', args: [id] }),
                c.readContract({ address: env.CREDITS, abi: creditsAbi, functionName: 'isApprovedForAll', args: [seller, operator] }),
              ]).then(([o, ok]) => o.toLowerCase() === seller.toLowerCase() && ok, () => false),
            ),
          ),
    hasCode: (a) => hasCodeAt(env, a),
  });
}

/// What a union could ever take, by the edition's traits: its rules, its own list, and on a sheet with no open slot
/// a painted slot of the Credit's kind. None of it changes, so it's worked out once per union per isolate (in the
/// ChainBook, where scans run, once for the site). The scan asks the union's canTake only about these, so a narrow
/// union's scan no longer asks it about every listing on the market; canTake still has the last word. Null when it
/// can't be worked out now: every listing is asked about, as before.
const admitting = new Map<string, Promise<((id: number) => boolean) | null>>();
function admitsOf(env: Env, batch: Address): Promise<((id: number) => boolean) | null> {
  const k = batch.toLowerCase();
  let p = admitting.get(k);
  if (!p) {
    const origin = `https://${SITE_HOST}`; // the assets binding reads by path; any origin of ours does
    p = (async () => {
      const s = (await client(env).readContract({ address: batch, abi: batchAbi, functionName: 'summary' })) as unknown as {
        filter: Filter & { layout0: bigint; layout1: bigint; layoutTrait?: number };
        allowlistSize: bigint;
      };
      const f = s.filter;
      const [ok, table] = await Promise.all([predicate(env.ASSETS, origin, { ...rulesOf(f), live: await liveTable(env, batch) }), load(env.ASSETS, origin)]);
      const listed = Number(s.allowlistSize) > 0;
      const list = listed ? await allowlistOf(env, batch) : null;
      if (listed && !list) throw new Error('the union’s list can’t be read now');
      const on = list ? new Set(list) : null;
      const slots = Array.from({ length: 80 }, (_, i) => Number((BigInt(i < 64 ? f.layout0 : f.layout1) >> BigInt(4 * (i < 64 ? i : i - 64))) & 15n));
      const kinds = slots.some(Boolean) && !slots.includes(0) ? new Set(slots) : null; // with an open slot, any kind fits
      const trait = Number(f.layoutTrait ?? 0);
      return (id: number) => ok(id) && (!on || on.has(id)) && (!kinds || kinds.has(keyOf(trait, table[id - 1] ?? 0)));
    })().catch((e) => {
      console.warn('[scan] rules unread', safeError(e));
      admitting.delete(k);
      return null;
    });
    admitting.set(k, p);
  }
  return p;
}

/// Most Credits the deep pass hands the scan, cheapest first.
const DEEP_MAX = 60;
/// A union that fewer Credits than this fit is narrow: OpenSea's cheapest pages can hold none of its listings.
const NARROW = 12_000;
/// The orders of these Credits (the Worker's pick, deepCandidates) not yet weighed by the scan, cheapest first, read
/// from OpenSea four at a time.
async function deepOrders(env: Env, ids: readonly string[], seen: ReadonlySet<string>, need: number): Promise<Cand[]> {
  const want = ids.filter((id) => !seen.has(id)).slice(0, need + 10);
  const out: Cand[] = [];
  for (let i = 0; i < want.length; i += 4) for (const c of await Promise.all(want.slice(i, i + 4).map((id) => orderOf(env, id)))) if (c) out.push(c);
  return out;
}
/// Which Credits a union takes, by its rules and its own list, kept per isolate (a union's rules never change); null
/// for a union so many Credits fit that OpenSea's cheapest pages always have some.
const narrowUnions = new Map<string, Promise<{ fits: (id: number) => boolean; list: number[] | null } | null>>();
/// For a narrow union (its own list of Credits, a rare trait), the Credits for sale that fit it, cheapest first, from
/// the market book: the scan reads their orders once OpenSea's cheapest pages run out (deepOrders). Null otherwise.
async function deepCandidates(env: Env, url: URL, ctx: ExecutionContext, batch: Address): Promise<string[] | null> {
  if (!hasSweeper(env) || !env.MARKET || !env.OPENSEA_API_KEY) return null;
  const k = batch.toLowerCase();
  let rule = narrowUnions.get(k);
  if (!rule) {
    rule = (async () => {
      const s = (await client(env).readContract({ address: batch, abi: batchAbi, functionName: 'summary' })) as unknown as { filter: Filter; allowlistSize: bigint };
      const fits = await predicate(env.ASSETS, url.origin, { ...rulesOf(s.filter), live: await liveTable(env, batch) });
      if (Number(s.allowlistSize) > 0) {
        const list = await allowlistOf(env, batch);
        if (!list) throw new Error('the union’s list can’t be read now');
        const on = new Set(list);
        return { fits: (id: number) => on.has(id) && fits(id), list };
      }
      let n = 0;
      for (let id = 1; id <= SUPPLY && n < NARROW; id++) if (fits(id)) n++;
      return n < NARROW ? { fits, list: null } : null;
    })();
    narrowUnions.set(k, rule);
    rule.catch(() => narrowUnions.get(k) === rule && narrowUnions.delete(k));
  }
  const r = await rule;
  if (!r) return null;
  const rows = r.list ? ((await book(env).getMany(r.list.map(String))).rows as unknown as Row[]) : await marketRows(env, url, ctx);
  return rows
    .filter((x) => x[2] === 'opensea' && r.fits(Number(x[0])))
    .sort((a, b) => (BigInt(a[1]) < BigInt(b[1]) ? -1 : BigInt(a[1]) > BigInt(b[1]) ? 1 : 0))
    .slice(0, DEEP_MAX)
    .map((x) => String(x[0]));
}
/// The market book as /market.json has it: when it last changed, and its rows (id, price, source, a, b) cheapest first.
/// The colo's copy, parsed and sorted once per isolate for 30 s.
let bookMemo: { at: number; book: Promise<{ at: number; rows: Row[]; ids?: Set<string> }> } | null = null;
function marketBook(env: Env, url: URL, ctx: ExecutionContext): Promise<{ at: number; rows: Row[]; ids?: Set<string> }> {
  if (bookMemo && Date.now() - bookMemo.at < 30_000) return bookMemo.book;
  const book_ = (async () => {
    const key = new Request(`${url.origin}/market.json/v2`);
    const hit = await caches.default.match(key);
    const body = hit ? await hit.text() : await book(env).snapshot();
    if (!hit) ctx.waitUntil(caches.default.put(key, new Response(body, { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=30' } })));
    const j = JSON.parse(body) as { at: number; items: string[][] };
    // Each price parsed once, not twice per comparison: the Buy tabs read this book now too.
    const rows = j.items
      .map((x) => ({ p: BigInt(x[1]), r: [x[0], x[1], x[2], x[3], x[4], '', 0] as Row }))
      .sort((a, b) => (a.p < b.p ? -1 : a.p > b.p ? 1 : 0))
      .map((x) => x.r);
    return { at: j.at, rows };
  })();
  bookMemo = { at: Date.now(), book: book_ };
  book_.catch(() => bookMemo?.book === book_ && (bookMemo = null));
  ctx.waitUntil(book_.catch(() => {})); // shared for 30 s: kept going if this request's visitor leaves (see shared)
  return book_;
}
const marketRows = async (env: Env, url: URL, ctx: ExecutionContext) => (await marketBook(env, url, ctx)).rows;

/// Orders the deep pass read, a minute each (in the ChainBook, where scans run, that's for the whole site).
const orders = new Map<string, { at: number; p: Promise<Cand | null> }>();
function orderOf(env: Env, id: string): Promise<Cand | null> {
  const hit = orders.get(id);
  if (hit && Date.now() - hit.at < 60_000) return hit.p;
  if (orders.size > 2000) for (const [k, v] of orders) if (Date.now() - v.at >= 60_000) orders.delete(k);
  // A failed read (a rate limit) is nothing this time, not remembered as "no listing".
  const entry: { at: number; p: Promise<Cand | null> } = { at: Date.now(), p: Promise.resolve(null) };
  entry.p = bestOrder(env.OPENSEA_API_KEY!, env.OPENSEA_SLUG, env.CREDITS, id).catch(() => {
    if (orders.get(id) === entry) orders.delete(id);
    return null;
  });
  orders.set(id, entry);
  return entry.p;
}

const BATCH_CREATED = parseAbiItem('event BatchCreated(address indexed batch, address indexed creator, string name, uint256 index)');
/// A union's own list of Credits (Batch's allowlist, set once when it was made), ascending: from the transaction that
/// made it (the factory's create call), or failing that asked of the union for every Credit. Kept in KV for good.
/// Null when it can't be read now; [] for a union without one.
async function allowlistOf(env: Env, batch: Address): Promise<number[] | null> {
  const k = `allowlist:${batch.toLowerCase()}`;
  const kept = await keptGet(env, k);
  if (kept) return JSON.parse(kept) as number[];
  const c = client(env);
  const size = Number(await c.readContract({ address: batch, abi: batchAbi, functionName: 'allowlistSize' }).catch(() => -1n));
  if (size < 0) return null;
  if (!size) return [];
  let ids: number[] | null = null;
  try {
    const [log] = await c.getLogs({ address: env.FACTORY, event: BATCH_CREATED, args: { batch }, fromBlock: env.CHAIN_ID === '1' ? ACTIVITY_FROM : 0n });
    const tx = log ? await c.getTransaction({ hash: log.transactionHash! }) : null;
    if (tx && tx.to?.toLowerCase() === env.FACTORY.toLowerCase()) {
      const call = decodeFunctionData({ abi: factoryAbi, data: tx.input });
      if (call.functionName === 'create') {
        const list = [...new Set((call.args[2] as readonly bigint[]).map(Number))].sort((a, b) => a - b);
        if (list.length === size) ids = list;
      }
    }
  } catch {}
  // Made some other way (through a smart wallet, say): the union answers for every Credit, 2,000 to a call.
  if (!ids && hasMulticall(env)) {
    try {
      const found: number[] = [];
      for (let from = 1; from <= SUPPLY; from += 2000) {
        const part = Array.from({ length: Math.min(2000, SUPPLY - from + 1) }, (_, i) => from + i);
        const res = await c.multicall({ contracts: part.map((id) => ({ address: batch, abi: batchAbi, functionName: 'allowed', args: [BigInt(id)] }) as const), allowFailure: false, multicallAddress: MULTICALL3, batchSize: 1_000_000 });
        part.forEach((id, i) => res[i] && found.push(id));
      }
      if (found.length === size) ids = found;
    } catch {}
  }
  if (ids) await keptPut(env, k, JSON.stringify(ids));
  return ids;
}

/// A wallet's primary ENS name and its avatar (ENS's own metadata service, so this Worker never fetches a URL a name
/// owner chose), the avatar only when the name has an avatar record (most don't): the colo's copy, else another data center's from KV, else the chain. `ttl`: a day with a name, an
/// hour without, a minute after a failed lookup. `gate`, asked before a chain lookup: true (over the rate limit) is
/// null.
async function ensOf(env: Env, url: URL, ctx: ExecutionContext, addr: Address, gate?: () => Promise<boolean>): Promise<{ name: string | null; avatar: string | null; ttl: number } | null> {
  const cache = caches.default;
  const key = new Request(`${url.origin}/ens/v2/${addr}`); // v2: avatar only with an avatar record
  const hit = await cache.match(key);
  if (hit) return { ...((await hit.json()) as { name: string | null; avatar: string | null }), ttl: Number(hit.headers.get('cache-control')?.match(/max-age=(\d+)/)?.[1] ?? 3600) };
  const kvKey = `ens2:${addr}`;
  const kept = await keptGet(env, kvKey);
  if (kept) {
    ctx.waitUntil(cache.put(key, new Response(kept, { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=3600' } })));
    return { ...(JSON.parse(kept) as { name: string | null; avatar: string | null }), ttl: 3600 };
  }
  if (gate && (await gate())) return null;
  const rpc = env.ENS_RPC || (env.CHAIN_ID === '1' ? rpcUrl(env) : 'https://eth.drpc.org');
  const c = createPublicClient({ chain: mainnet, transport: http(rpc, { timeout: 5_000 }), ccipRead: namesCcip });
  let name: string | null = null;
  let ttl = 86400;
  let has = false;
  try {
    name = await c.getEnsName({ address: addr });
    if (!name) ttl = 3600;
    else has = !!(await c.getEnsText({ name, key: 'avatar' }));
  } catch {
    ttl = 60;
  }
  const avatar = name && has ? `https://metadata.ens.domains/mainnet/avatar/${encodeURIComponent(name)}` : null;
  const body = JSON.stringify({ name, avatar });
  // Only names go to KV: an address without one (most, and any made up) is kept in this data center only.
  ctx.waitUntil(Promise.all([cache.put(key, new Response(body, { headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${ttl}` } })), name ? keptPut(env, kvKey, body, ttl) : null]));
  return { name, avatar, ttl };
}

/// A Credits contract's art contract, as Credits itself names it (`art()`): the app asks it for a Credit's traits
/// (describe) the way a batch does, and /art draws with it. Read once per isolate per Credits contract (the
/// configured one, and mainnet's for previews); only a well-formed nonzero address is ever returned.
const artAddrs = new Map<string, ReturnType<typeof shared<string | null>>>();
/// Jack's Statements, as far as the Worker reads it: the drawing of one Statement, and how many have been made.
const statementsAbi = [
  { type: 'function', name: 'statementSVG', stateMutability: 'view', inputs: [{ type: 'uint256' }], outputs: [{ type: 'string' }] },
  { type: 'function', name: 'tokenURI', stateMutability: 'view', inputs: [{ type: 'uint256' }], outputs: [{ type: 'string' }] },
  { type: 'function', name: 'supply', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
] as const;
/// How many Statements have been made (supply()), read at most once per `maxMs` per isolate; null when it can't be
/// read (a contract without it), and then nothing is ruled out.
const countKept = new Map<string, ReturnType<typeof shared<number | null>>>();
function statementCount(env: Env, statements: Address, maxMs: number): Promise<number | null> {
  const k = `${statements.toLowerCase()}:${maxMs}`;
  let count = countKept.get(k);
  if (!count) countKept.set(k, (count = shared<number | null>(() => maxMs)));
  return count(undefined, () => client(env).readContract({ address: statements, abi: statementsAbi, functionName: 'supply' }).then(Number, () => null));
}
/// Whether a read failed because the contract reverted with a reason (a custom error, say), not because it couldn't be
/// reached.
const refused = (e: unknown) => e instanceof BaseError && !!e.walk((x) => x instanceof ContractFunctionRevertedError && !!(x.raw || x.signature));
/// The factory's burn contract (lowercase), or null until one is active. Read once a minute per isolate; once set it
/// can never change (BatchFactory: AssemblerFixed). These lookups are shared like the index (see shared): /rpc
/// awaits them before every call to a union.
const assemblerKept = shared<string | null>((a) => (a ? Infinity : 60_000));
function assemblerOf(env: Env, ctx?: ExecutionContext): Promise<string | null> {
  return assemblerKept(ctx, () =>
    client(env)
      .readContract({ address: env.FACTORY as Address, abi: factoryAbi, functionName: 'assembler' })
      .then((a) => (/^0x0{40}$/i.test(a as string) ? null : (a as string).toLowerCase()))
      .catch(() => null),
  );
}

/// The Statements contract burned unions mint into: the factory's burn contract's statement(). Read once a minute per
/// isolate; null until a burn contract is active.
const statementsKept = shared<Address | null>(() => 60_000);
/// The token a token union's Statement converts into (TokenAdapter.token()), for its symbol and balances. A minute.
const tokenKept = shared<Address | null>(() => 60_000);
function tokenOf(env: Env, ctx?: ExecutionContext): Promise<Address | null> {
  const adapter = addrOrNull(env.TOKEN_ADAPTER);
  if (!adapter) return Promise.resolve(null);
  return tokenKept(ctx, () =>
    client(env)
      .readContract({ address: adapter, abi: tokenAdapterAbi, functionName: 'token' })
      .then((a) => addrOrNull(a as string))
      .catch(() => null),
  );
}
/// The Bars edition's drawing as /bar/<n>.svg reads it, and BALANCE's ink: each wallet's BALANCE as a CMYK mix.
const barArtAbi = [
  { type: 'function', name: 'minted', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'image', stateMutability: 'view', inputs: [{ type: 'uint256' }], outputs: [{ type: 'string' }] },
  { type: 'function', name: 'art', stateMutability: 'pure', inputs: [{ type: 'uint256' }, { type: 'uint256[4]' }], outputs: [{ type: 'string' }] },
  { type: 'function', name: 'inkOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256[4]' }] },
] as const;
/// A Bar's drawing framed to its number. The edition centres one 10-unit cell per digit on a white square at least 110
/// units a side, which leaves a 28px tile a few specks; the frame is a square just around that row, 5 units of paper on
/// each side. A drawing in any other shape is left as it is.
function frameBar(svg: string, digits: number): string {
  return svg.replace(/viewBox="0 0 (\d+) \1"/, (all, side: string) => {
    const w = digits * 10 + 10, x = (Number(side) - w) / 2;
    return x > 0 ? `viewBox="${x} ${x} ${w} ${w}"` : all;
  });
}
/// `amount` split across the four inks in `ink`'s proportions, the remainder to the largest leftovers (as the edition's
/// page previews a deposit). No ink at all: none, which the edition draws in black.
function inkShare(ink: readonly bigint[], amount: bigint): readonly [bigint, bigint, bigint, bigint] {
  const total = ink.reduce((a, b) => a + b, 0n);
  if (ink.length !== 4 || !total) return [0n, 0n, 0n, 0n];
  const out = ink.map((x) => (x * amount) / total), rest = ink.map((x) => (x * amount) % total);
  for (let left = amount - out.reduce((a, b) => a + b, 0n); left > 0n; left--) {
    const k = rest.indexOf(rest.reduce((a, b) => (b > a ? b : a)));
    out[k]++;
    rest[k] = -1n;
  }
  return [out[0], out[1], out[2], out[3]];
}
/// BALANCE's artwork contract (the token's artwork()), as far as the Worker reads it: which Balance a wallet holds, and
/// its drawing. Its address never changes once read.
const balanceArtAbi = [
  { type: 'function', name: 'tokenIdOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'tokenURI', stateMutability: 'view', inputs: [{ type: 'uint256' }], outputs: [{ type: 'string' }] },
  { type: 'function', name: 'ownerOf', stateMutability: 'view', inputs: [{ type: 'uint256' }], outputs: [{ type: 'address' }] },
] as const;
const artworkKept = shared<Address | null>((a) => (a ? Infinity : 60_000));
function artworkOf(env: Env, token: Address, ctx?: ExecutionContext): Promise<Address | null> {
  return artworkKept(ctx, () =>
    client(env)
      .readContract({ address: token, abi: [{ type: 'function', name: 'artwork', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] }] as const, functionName: 'artwork' })
      .then((a) => addrOrNull(a as string))
      .catch(() => null),
  );
}
function statementsOf(env: Env, ctx?: ExecutionContext): Promise<Address | null> {
  return statementsKept(ctx, () => {
    const c = client(env);
    return c
      .readContract({ address: env.FACTORY as Address, abi: factoryAbi, functionName: 'assembler' })
      .then((a) => (/^0x0{40}$/i.test(a as string) ? null : c.readContract({ address: a as Address, abi: [{ type: 'function', name: 'statement', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] }] as const, functionName: 'statement' })))
      .then((a) => (a && /^0x[0-9a-fA-F]{40}$/.test(a) && !/^0x0{40}$/i.test(a) ? (a as Address) : null))
      .catch(() => null);
  });
}
/// The SVG in a tokenURI's image: the JSON and the image each a data URI, as base64 or as text.
/// A tokenURI's traits (data: JSON), as plain { trait_type, value } pairs; none when it can't be read.
function attributesOf(uri: string): { trait_type: string; value: string | number; display_type?: string }[] {
  try {
    const m = uri.match(/^data:[^,]*?(;base64)?,([\s\S]*)$/);
    if (!m) return [];
    const body = m[1] ? new TextDecoder().decode(Uint8Array.from(atob(m[2]), (ch) => ch.charCodeAt(0))) : decodeURIComponent(m[2]);
    const list = (JSON.parse(body) as { attributes?: unknown }).attributes;
    return Array.isArray(list)
      ? list
          .filter((a): a is { trait_type: string; value: string | number; display_type?: string } => !!a && typeof a.trait_type === 'string' && (typeof a.value === 'string' || typeof a.value === 'number'))
          .map((a) => ({ trait_type: a.trait_type.slice(0, 64), value: typeof a.value === 'string' ? a.value.slice(0, 64) : a.value, ...(typeof a.display_type === 'string' ? { display_type: a.display_type.slice(0, 16) } : {}) }))
      : [];
  } catch {
    return [];
  }
}
function imageOf(uri: string): string | null {
  const data = (u: string) => {
    const m = u.match(/^data:[^,]*?(;base64)?,([\s\S]*)$/);
    if (!m) return null;
    if (m[1]) return new TextDecoder().decode(Uint8Array.from(atob(m[2]), (ch) => ch.charCodeAt(0)));
    try {
      return decodeURIComponent(m[2]);
    } catch {
      return m[2];
    }
  };
  try {
    const image = (JSON.parse(data(uri) ?? '') as { image?: unknown }).image;
    return typeof image === 'string' ? data(image) : null;
  } catch {
    return null;
  }
}

function artOf(env: Env, credits: Address = env.CREDITS, c: ReturnType<typeof client> = client(env), ctx?: ExecutionContext): Promise<string | null> {
  const key = credits.toLowerCase();
  let kept = artAddrs.get(key);
  // A failed read is retried on the next call rather than remembered.
  if (!kept) artAddrs.set(key, (kept = shared<string | null>((v) => (v ? Infinity : 0))));
  return kept(ctx, () =>
    c
      .readContract({ address: credits, abi: creditsAbi, functionName: 'art' })
      .then((a) => {
        const v = String(a).toLowerCase();
        return /^0x[0-9a-f]{40}$/.test(v) && !/^0x0+$/.test(v) ? v : null;
      })
      .catch(() => null),
  );
}

/// Blocks a landed transaction can hold a buy lock for: about the life of a lock (locks.ts CAP).
const LOCK_BLOCKS = 50n;
/// Whether `tx` can hold a buy lock on `batch` for `account`: sent by that account, buying into this union (the
/// Sweeper's sweep or sweepAll), depositing into it (the factory's deposit) or sending a Credit straight in (Credits'
/// safeTransferFrom), and pending or landed in the last LOCK_BLOCKS blocks. 'unseen': the network hasn't shown it yet
/// (a private mempool shows it only once it lands).
async function lockTx(env: Env, batch: Address, account: string, tx: Hex): Promise<'ok' | 'unseen' | 'bad'> {
  const c = client(env);
  const t = await c.getTransaction({ hash: tx }).catch(() => null);
  if (!t) return 'unseen';
  const to = t.to?.toLowerCase();
  const into = (abi: readonly unknown[], fns: string[], arg: number) => {
    try {
      const call = decodeFunctionData({ abi: abi as typeof factoryAbi, data: t.input });
      return fns.includes(call.functionName) && String((call.args as readonly unknown[])[arg]).toLowerCase() === batch;
    } catch {
      return false;
    }
  };
  const ok =
    t.from.toLowerCase() === account &&
    (((to === env.SWEEPER.toLowerCase() || to === tokenSweeper(env)?.toLowerCase()) && into(sweeperAbi, ['sweep', 'sweepAll'], 0)) ||
      ((to === env.FACTORY.toLowerCase() || to === addrOrNull(env.TOKEN_FACTORY)?.toLowerCase()) && into(factoryAbi, ['deposit'], 0)) ||
      (to === env.CREDITS.toLowerCase() && into(creditsAbi, ['safeTransferFrom'], 1)));
  if (!ok) return 'bad';
  if (t.blockNumber !== null && (await c.getBlockNumber()) - t.blockNumber > LOCK_BLOCKS) return 'bad';
  return 'ok';
}

/// Whether an address is one of our factory's batches. Positives are cached forever (a batch is one for good).
async function isBatch(env: Env, url: URL, addr: Address): Promise<boolean> {
  const cache = caches.default;
  const key = new Request(`${url.origin}/isbatch/${env.FACTORY.toLowerCase()}/${addr.toLowerCase()}`);
  const hit = await cache.match(key);
  if (hit) return (await hit.text()) === '1';
  let ok = false;
  // A union from either factory: the auction one, or the token one once it's deployed (same Batch code).
  const tokens = addrOrNull(env.TOKEN_FACTORY);
  try {
    ok = await client(env).readContract({ address: env.FACTORY, abi: factoryAbi, functionName: 'isBatch', args: [addr] });
    if (!ok && tokens) ok = await client(env).readContract({ address: tokens, abi: factoryAbi, functionName: 'isBatch', args: [addr] });
  } catch {
    return false;
  }
  await cache.put(key, new Response(ok ? '1' : '0', { headers: { 'cache-control': `public, max-age=${ok ? 31536000 : 60}` } }));
  return ok;
}

/// Credits per block of wall.bin, as scripts/bins.mjs cuts them.
const WALL_BLOCK = 4096;

/// /<file>.bin and /wall/<k>.bin: the edition's data files. The build keeps a brotli and a gzip copy beside each
/// (scripts/bins.mjs), handed out as they are, since Cloudflare leaves application/octet-stream uncompressed. The
/// app asks with the file's content hash (?v=), so the browser keeps it for good; without one, for five minutes.
/// Null when there is no such file: the request then goes to the assets as before. The Worker's own reads
/// (env.ASSETS) never come through here, so they still get the raw bytes.
async function serveBin(req: Request, env: Env, url: URL, name: string): Promise<Response | null> {
  const asset = (path: string) =>
    env.ASSETS.fetch(new Request(`${url.origin}/${path}`)).then((r) => (r.ok && !(r.headers.get('content-type') ?? '').includes('text/html') ? r : null));
  // Encodings the client takes (q=0 means no).
  const takes = new Set(
    (req.headers.get('accept-encoding') ?? '')
      .split(',')
      .map((p) => p.trim().split(';'))
      .filter(([, q]) => !q || !/^\s*q\s*=\s*0(\.0*)?\s*$/.test(q))
      .map(([e]) => e.trim().toLowerCase()),
  );
  let found: Response | null = null, encoding = '';
  // Cloudflare hands the Worker a normalized Accept-Encoding and decompresses for clients that can't take the
  // encoding. `vite preview` can't pass a precompressed body on, so on localhost the raw file goes.
  for (const [enc, ext] of [['br', 'br'], ['gzip', 'gz']] as const) {
    if (!takes.has(enc) || isDev(url)) continue;
    found = await asset(`${name}.bin.${ext}`);
    if (found) {
      encoding = enc;
      break;
    }
  }
  found ??= await asset(`${name}.bin`);
  let body: BodyInit | null = found?.body ?? null;
  if (!found) {
    // Development serves public/ as it is, without the build's blocks: cut the block from wall.bin here.
    const k = Number(name.match(/^wall\/(\d+)$/)?.[1] ?? -1);
    const whole = k >= 0 && isDev(url) ? await asset('wall.bin') : null;
    if (!whole) return null;
    const cut = (await whole.arrayBuffer()).slice(k * WALL_BLOCK * 32, (k + 1) * WALL_BLOCK * 32);
    if (!cut.byteLength) return null;
    body = cut;
  }
  const h = new Headers({
    'content-type': 'application/octet-stream',
    vary: 'accept-encoding',
    'cache-control': isDev(url) ? 'no-cache' : url.searchParams.has('v') ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
  });
  if (encoding) h.set('content-encoding', encoding);
  const len = found?.headers.get('content-length');
  if (len) h.set('content-length', len);
  const res = new Response(req.method === 'HEAD' ? null : body, { headers: h, encodeBody: encoding ? 'manual' : 'automatic' });
  if (encoding) precompressed.add(res);
  return res;
}
