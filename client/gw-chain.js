/*
 * GREAT WORK! — chain client (shared by the Node CLIs and the browser bundle)
 *
 * The verifier program (contract/program) takes a submission:
 *   u8 version (3) | u8 puzzle id | u8 name len | u8 username len | name |
 *   username | codec v2 machine bytes
 * with the puzzle's prize-escrow account listed read-write (whether or not an
 * escrow is open there — see escrowAddress), and, only when the machine is
 * VERIFIED, emits one GW!2 event naming the
 * SOLVER — the account the chain saw authorize the call: the fee payer when it
 * signed directly, or the passkey wallet the passkey manager just validated —
 * with cost/cycles/area/sum, the machine bytes and the names, so the
 * leaderboard is nothing but the program's event log and every submitted
 * solution can be replayed by anyone. Rejections and faults revert with a
 * code this module decodes (mirrors contract/program/src/gw_verifier.c and
 * the GW_ERR_* / GW_FAULT_* tables in contract/gw.h — keep them in sync).
 *
 * The prize escrow (SPEC §13, FORMAT.md "Prize escrow"): one account per
 * puzzle at the verifier's derived address; its balance is the pot, its data
 * the crown and `best`, the lowest sum it has seen. OPEN (anyone; a fuse
 * length and optionally a bar: a machine, normally the record, whose sum the
 * first crown must beat), plain transfers into an existing escrow to deposit,
 * CLAIM (anyone, after the fuse; pays the champion).
 *
 * Two identities:
 *   - a "payer": a raw Ed25519 key kept locally. It signs and pays (fees are
 *     zero for these transactions). Submitting directly with it makes it the solver too.
 *   - a "passkey wallet": a passkey-manager account whose authority is a
 *     WebAuthn P-256 credential. Submitting through it means the passkey signs
 *     the exact instruction (puzzle, names, machine) and the manager vouches
 *     for the wallet to the verifier — the solver is the wallet, the payer is
 *     only paying, and no UI bug can credit anyone but the key that signed.
 */
import { createThruClient, keys, Pubkey, Signature, Filter, FilterParamValue, PageRequest, deriveProgramAddress, EOA_PROGRAM_ID } from '@thru/sdk';
import * as PM from '@thru/programs/passkey-manager';

export const NETWORKS = {
  betanet: {
    name: 'betanet',
    rpc: 'https://rpc.betanet.thru.org',
    // contract/program/DEPLOYMENTS.md. Managed-program addresses are fixed by
    // the seed and the manager program, so these are known before the deploy:
    // `thru program create greatwork-v3 …` lands exactly here (client/test.js
    // re-derives both). Alphanet was reset around 2026-09-30; the old
    // greatwork-v2 (taaX8rNM…) is gone with it.
    program: 'taWilrUWWu-_nAzyv3koRVoQQOnIepAGVe1tkzbnu3XNdZ',          // seed greatwork-v3
    programSeed: 'greatwork-v3',
    // Start before both Betanet deployments. Scanning from genesis hits the public RPC limit.
    fromSlot: 12735000n,
    // a second copy of the same program for automated tests, so test runs never
    // touch the record: point a test at it with NETWORKS.betanet.program = testProgram
    testProgram: 'tar_NQqeiWnJEIhya2UBpcEpxV4UKBpbnRGf6cMpay0EiS',      // seed greatwork-test
    testProgramSeed: 'greatwork-test',
  },
};
export const IX_VERSION = 3;
export const EVENT_MAGIC = 'GW!2';
export const EVENT_HDR = 58;
export const NAME_MAX = 32, USER_MAX = 24;
export const PASSKEY_MANAGER = PM.PASSKEY_MANAGER_PROGRAM_ADDRESS;
const COMPUTE_UNITS = 300_000_000;   // the sim needs ~15-60M

/* Resource requests for every transaction this module builds. @thru/sdk 0.4.1
 * defaults compute, state and memory units to 0; the Thru CLI's builders
 * (rpc/thru-base/src/txn_tools.rs) ask for 10,000 memory units, and for the
 * 4 KiB state footprint (data + the 64-byte account meta, rounded up) of each
 * account the transaction creates or grows — and 0 state units otherwise,
 * since any request above 0 is refused while the chain has no active-state
 * headroom. */
export const MEMORY_UNITS = 10_000;
export const stateUnitsFor = (dataBytes) => Math.ceil((dataBytes + 64) / 4096);
export const UNITS = {
  call:    { computeUnits: COMPUTE_UNITS, stateUnits: 0, memoryUnits: MEMORY_UNITS },   // SUBMIT, CLAIM, reopen, passkey calls, deposits
  open:    { computeUnits: COMPUTE_UNITS, stateUnits: stateUnitsFor(80), memoryUnits: MEMORY_UNITS },   // INIT, or an OPEN that creates the 80-byte escrow
  account: { computeUnits: 10_000, stateUnits: stateUnitsFor(0), memoryUnits: MEMORY_UNITS },   // a fresh key's own account
  create:  { computeUnits: COMPUTE_UNITS, stateUnits: 1, memoryUnits: MEMORY_UNITS },   // passkey wallet / credential lookup (< 4 KiB each)
};const TRACK_TIMEOUT_MS = 90_000;

// contract/gw.h enum order
export const ERRORS = [
  'ok', 'malformed solution bytes', 'too many parts', 'bad gripper count', 'bad arm length',
  'tape longer than the cap', 'bad op', 'elbow parent must precede its child', 'elbow mount off the parent',
  'elbow chain too deep', 'two bases on one cell', 'a tip-mounted child replaces the grabber: parent cannot grab or pivot',
  'glyph shape is fixed', 'glyph overlap', 'base on a glyph cell', 'exceeds engine capacity',
  'no board layout (v1 code)', 'placements are not exactly the puzzle\'s reagents', 'no product glyph',
];
export const FAULTS = ['none', 'collision', 'overconstraint', 'grab-cycle', 'exhaustion'];

export function describeRevert(code) {
  code = Number(code);
  if (code === 0x01) return 'bad instruction data';
  if (code === 0x02) return 'unknown puzzle';
  if (code === 0x03) return 'program out of memory';
  if (code === 0x04) return 'event rejected';
  if (code === 0x05) return 'no authorized solver (the caller vouched for nobody)';
  if (code === 0x06) return "the puzzle's escrow account is missing from the transaction (an outdated client?)";
  if (code === 0x07) return "escrow account unusable (not read-write, not the program's, or bad data)";
  if (code === 0x09) return "this puzzle's escrow is still contested: it can be reopened only after it pays out, or after its bar lapses unbeaten";
  if (code === 0x0A) return 'bad escrow arguments (the fuse must be 10 minutes to 30 days)';
  if (code === 0x0B) return 'this puzzle has no escrow';
  if (code === 0x0C) return 'nobody holds the crown yet';
  if (code === 0x0D) return 'the fuse is still burning';
  if (code === 0x0E) return "the champion's account must be in the transaction, read-write";
  if (code === 0x0F) return 'the payout transfer was refused (try again with more compute / memory units); nothing was settled';
  if (code === 0x10) return 'the chain reported no block time';
  if (code === 0x11) return 'this escrow has already paid out';
  if (code === 0x12) return "the escrow account is compressed, or the champion's account is missing or compressed: decompress it first (anyone may), then retry";
  if (code === 0x13) return "this puzzle's escrow account reads as absent: never created (send INIT; the client does it for you) or compressed (decompress it)";
  if (code === 0x14) return 'a verified sum out of the range the escrow can hold';
  if (code === 0xBADBAD) return 'engine capacity panic';
  if (code >= 0x100 && code < 0x200) return 'rejected: ' + (ERRORS[code - 0x100] || 'error ' + (code - 0x100));
  if (code >= 0x200 && code < 0x300) return 'faulted: ' + (FAULTS[code - 0x200] || 'fault ' + (code - 0x200));
  return 'error ' + code;
}

const utf8 = (str) => new TextEncoder().encode(str || '');
const text = (bytes) => new TextDecoder().decode(bytes);
export function cleanName(str, max) {
  return String(str || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

// name: what the solver called this solution (<= 32 bytes); user: who they are (<= 24 bytes)
export function encodeSubmission(puzzleId, machineBytes, { name = '', user = '' } = {}) {
  const n = utf8(cleanName(name, NAME_MAX)), u = utf8(cleanName(user, USER_MAX));
  if (n.length > NAME_MAX) throw new Error('solution name too long');
  if (u.length > USER_MAX) throw new Error('username too long');
  const out = new Uint8Array(4 + n.length + u.length + machineBytes.length);
  out[0] = IX_VERSION; out[1] = puzzleId; out[2] = n.length; out[3] = u.length;
  out.set(n, 4); out.set(u, 4 + n.length); out.set(machineBytes, 4 + n.length + u.length);
  return out;
}

export function parseScoreEvent(payload) {
  if (!payload || payload.length < EVENT_HDR) return null;
  if (String.fromCharCode(payload[0], payload[1], payload[2], payload[3]) !== EVENT_MAGIC) return null;
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const mlen = dv.getUint16(6, true), nlen = payload[56], ulen = payload[57];
  if (payload.length !== EVENT_HDR + mlen + nlen + ulen) return null;
  const solverBytes = payload.slice(8, 40);
  const m0 = EVENT_HDR, n0 = m0 + mlen, u0 = n0 + nlen;
  return {
    puzzle: payload[4],
    solver: Pubkey.from(solverBytes).toThruFmt(),
    cost: dv.getUint32(40, true), cycles: dv.getUint32(44, true),
    area: dv.getUint32(48, true), sum: dv.getUint32(52, true),
    machine: payload.slice(m0, n0),
    name: text(payload.slice(n0, u0)),
    user: text(payload.slice(u0)),
  };
}

export function createClient(network = NETWORKS.betanet) {
  return paceRpc(createThruClient({ baseUrl: network.rpc }));
}

// The public RPC limits bursts per caller: about a dozen calls inside a
// second gets `[resource_exhausted] rate limit exceeded` (gRPC code 8) on every
// call that follows, reads and sends alike. One decompress makes ~15 calls in a
// row, so it never got through. Space the unary calls out and retry a code-8
// refusal with backoff (a refused call never reached the node, so a retry is safe).
export const RPC_GAP_MS = 110, RPC_RETRIES = 6;
const RESOURCE_EXHAUSTED = 8;
const STREAMING_RPCS = new Set(['sendAndTrackTxn']);
export function paceRpc(client) {
  const ctx = client && client.ctx;
  if (!ctx || ctx.__paced) return client;
  ctx.__paced = true;
  let next = 0;
  const slot = async () => {
    const now = Date.now(), at = Math.max(now, next);
    next = at + RPC_GAP_MS;
    if (at > now) await new Promise(r => setTimeout(r, at - now));
  };
  for (const svc of ['query', 'command']) {
    const o = ctx[svc];
    if (!o) continue;
    for (const k of Object.keys(o)) {
      // sendAndTrackTxn is a server stream: it must stay a sync call that returns
      // an async iterable, so it is not wrapped.
      if (typeof o[k] !== 'function' || STREAMING_RPCS.has(k)) continue;
      const f = o[k].bind(o);
      o[k] = async (...args) => {
        for (let i = 0; ; i++) {
          await slot();
          try { return await f(...args); }
          catch (e) {
            if (!e || e.code !== RESOURCE_EXHAUSTED || i >= RPC_RETRIES) throw e;
            await new Promise(r => setTimeout(r, 400 * 2 ** i + Math.random() * 200));
          }
        }
      };
    }
  }
  return client;
}

// ---- payer: a raw Ed25519 keypair. Submitting with it directly makes it the solver. ----
export async function generateWallet() {
  const kp = await keys.generateKeyPair();
  return { address: kp.address, publicKey: kp.publicKey, privateKey: kp.privateKey };
}
export async function walletFromPrivateKey(privateKey) {
  const publicKey = await keys.fromPrivateKey(privateKey);
  return { address: Pubkey.from(publicKey).toThruFmt(), publicKey, privateKey };
}
export const hexToBytes = (hex) => Uint8Array.from(hex.replace(/^0x/, '').match(/../g).map(h => parseInt(h, 16)));
export const bytesToHex = (b) => [...b].map(x => x.toString(16).padStart(2, '0')).join('');

const fmtSignature = (s) => {
  if (!s) return null;
  if (typeof s === 'string') return s;
  if (s instanceof Uint8Array) { try { return Signature.from(s).toThruFmt(); } catch (e) { return bytesToHex(s); } }
  if (s.value instanceof Uint8Array) return fmtSignature(s.value);
  return typeof s.toThruFmt === 'function' ? s.toThruFmt() : String(s);
};

async function track(client, raw, onUpdate) {
  let last = null;
  for await (const u of client.transactions.sendAndTrack(raw, { timeoutMs: TRACK_TIMEOUT_MS })) {
    last = u;
    if (onUpdate) onUpdate(u);
    if (u.executionResult) break;
  }
  return last;
}

export async function accountExists(client, publicKey) {
  try { return !!(await client.accounts.get(publicKey)); }
  catch (e) {
    if (/not found|NotFound|does not exist/i.test(String(e && e.message || e))) return false;
    throw e;
  }
}

// A fresh key bootstraps itself: the create-account transaction carries a
// state proof of the account's absence and needs no funds.
export async function ensureAccount(client, wallet, onUpdate) {
  if (await accountExists(client, wallet.publicKey)) return { created: false };
  const txn = await client.accounts.create({ publicKey: wallet.publicKey, header: { ...UNITS.account } });
  await txn.sign(wallet.privateKey);
  const last = await track(client, txn.toWire(), onUpdate);
  const r = last && last.executionResult;
  if (!r) throw new Error('account creation timed out');
  if (r.vmError !== 0) throw new Error('account creation failed (vm ' + r.vmError + ', code ' + r.userErrorCode + ')');
  return { created: true, signature: fmtSignature(last.signature) };
}

// The program returns 0 (a wrapper such as the passkey manager treats any
// other exit code as failure); the score lives in the event. When the
// transaction is queryable, read it back so callers get the record.
async function settle(client, last, signature) {
  const r = last && last.executionResult;
  if (!r) throw new Error('timed out waiting for execution');
  if (r.vmError !== 0) {
    const code = Number(r.userErrorCode);
    const err = new Error(describeRevert(code));
    err.code = code; err.vmError = r.vmError; err.signature = signature; err.computeUnits = r.consumedComputeUnits;
    throw err;
  }
  let record = null;
  for (let i = 0; i < 6 && !record; i++) {          // the query side lags the tracker a little
    try { record = await getSubmission(client, signature); } catch (e) { record = null; }
    if (!record) await new Promise(res => setTimeout(res, 500));
  }
  return { signature, computeUnits: r.consumedComputeUnits, record, sum: record ? record.sum : null };
}

// the GW!2 record a submitted transaction produced (null if none / not yet visible)
export async function getSubmission(client, signature) {
  const txn = await client.transactions.get(signature);
  const events = (txn && txn.executionResult && txn.executionResult.events) || [];
  for (const ev of events) {
    const s = parseScoreEvent(ev.payload);
    if (s) { s.signature = signature; return s; }
  }
  return null;
}

// submit directly: the payer signs, pays, and is the solver
export async function submitSolution(client, { wallet, puzzleId, machineBytes, name, user, program = NETWORKS.betanet.program, onUpdate }) {
  await escrowReady(client, { puzzleId, program, init: () => initEscrow(client, { wallet, puzzleId, program, onUpdate }) });
  const built = await client.transactions.buildAndSign({
    feePayer: { publicKey: wallet.publicKey, privateKey: wallet.privateKey },
    program,
    instructionData: encodeSubmission(puzzleId, machineBytes, { name, user }),
    accounts: { readWrite: [escrowAddress(puzzleId, program)] },
    header: { fee: 0n, ...UNITS.call, expiryAfter: 100 },
  });
  const signature = fmtSignature(built.signature);
  const last = await track(client, built.rawTransaction, onUpdate);
  return settle(client, last, signature);
}

// ---- passkey wallet: a passkey-manager account whose authority is a WebAuthn credential ----
export const WALLET_NAME = 'great-work';     // part of the wallet seed: one wallet per passkey per app

// meta: { credentialId, publicKeyX, publicKeyY, rpId } as @thru/passkey/web returns it
export async function passkeyWalletAddress(meta) {
  const seed = await PM.createWalletSeed(WALLET_NAME, hexToBytes(meta.publicKeyX), hexToBytes(meta.publicKeyY));
  return PM.encodeAddress(await PM.deriveWalletAddress(seed, PASSKEY_MANAGER));
}

// Create the wallet if it does not exist (the payer pays; the passkey is its
// only authority) and register the credential -> wallet lookup so the same
// passkey can find its wallet from another device.
export async function ensurePasskeyWallet(client, { meta, payer, onUpdate }) {
  const x = hexToBytes(meta.publicKeyX), y = hexToBytes(meta.publicKeyY);
  const seed = await PM.createWalletSeed(WALLET_NAME, x, y);
  const walletBytes = await PM.deriveWalletAddress(seed, PASSKEY_MANAGER);
  const walletAddress = PM.encodeAddress(walletBytes);
  await ensureAccount(client, payer, onUpdate);
  let created = false;
  if (!(await accountExists(client, walletAddress))) {
    const proof = await client.proofs.generate({ address: walletAddress, proofType: 1 });
    if (!proof.proof || !proof.proof.length) throw new Error('no state proof for the new wallet');
    const ctx = PM.buildAccountContext({ walletAddress, readWriteAccounts: [], readOnlyAccounts: [], feePayerAddress: payer.address, programAddress: PASSKEY_MANAGER });
    const ix = PM.encodeCreateInstruction({
      walletAccountIdx: ctx.walletAccountIdx,
      authorityRecord: PM.createAuthorityRecord({ tag: 1, pubkeyX: x, pubkeyY: y }),
      seed, stateProof: proof.proof,
    });
    const txn = await client.transactions.build({
      feePayer: { publicKey: payer.publicKey }, program: PASSKEY_MANAGER, instructionData: ix,
      accounts: { readWrite: ctx.readWriteAddresses, readOnly: ctx.readOnlyAddresses }, header: { fee: 0n, ...UNITS.create },
    });
    await txn.sign(payer.privateKey);
    const last = await track(client, txn.toWire(), onUpdate);
    const r = last && last.executionResult;
    if (!r) throw new Error('wallet creation timed out');
    if (r.vmError !== 0) throw new Error('wallet creation failed (vm ' + r.vmError + ', code ' + r.userErrorCode + ')');
    created = true;
  }
  // credential lookup (best effort): lets a passkey find its wallet later
  let lookup = null;
  try {
    const credId = base64UrlToBytes(meta.credentialId);
    const lookupBytes = await PM.deriveCredentialLookupAddress(credId, PASSKEY_MANAGER);
    const lookupAddress = PM.encodeAddress(lookupBytes);
    if (!(await accountExists(client, lookupAddress))) {
      const proof = await client.proofs.generate({ address: lookupAddress, proofType: 1 });
      const ctx = PM.buildAccountContext({ walletAddress, readWriteAccounts: [lookupBytes], readOnlyAccounts: [], feePayerAddress: payer.address, programAddress: PASSKEY_MANAGER });
      const ix = PM.encodeRegisterCredentialInstruction({
        walletAccountIdx: ctx.walletAccountIdx, lookupAccountIdx: ctx.getAccountIndex(lookupBytes),
        seed: await PM.createCredentialLookupSeed(credId), stateProof: proof.proof,
      });
      const txn = await client.transactions.build({
        feePayer: { publicKey: payer.publicKey }, program: PASSKEY_MANAGER, instructionData: ix,
        accounts: { readWrite: ctx.readWriteAddresses, readOnly: ctx.readOnlyAddresses }, header: { fee: 0n, ...UNITS.create },
      });
      await txn.sign(payer.privateKey);
      const last = await track(client, txn.toWire(), onUpdate);
      lookup = last && last.executionResult && last.executionResult.vmError === 0 ? lookupAddress : null;
    } else lookup = lookupAddress;
  } catch (e) { lookup = null; }
  return { walletAddress, created, lookup };
}

// A passkey that signed a discoverable assertion knows only its credential id:
// the on-chain lookup maps it to the wallet, whose authority list holds the
// public key. Returns meta + walletAddress, or null if this passkey has none.
export async function findPasskeyWallet(client, { credentialId, rpId }) {
  const credId = base64UrlToBytes(credentialId);
  const lookupAddress = PM.encodeAddress(await PM.deriveCredentialLookupAddress(credId, PASSKEY_MANAGER));
  let acct;
  try { acct = await client.accounts.get(lookupAddress); } catch (e) { return null; }
  const walletBytes = PM.parseCredentialLookupWallet(accountData(acct));
  if (!walletBytes) return null;
  const walletAddress = PM.encodeAddress(walletBytes);
  const w = await client.accounts.get(walletAddress);
  const auths = PM.parseWalletAuthorities(accountData(w));
  const pk = auths.authorities.find(a => a.kind === 'passkey');
  if (!pk) return null;
  return { walletAddress, authIdx: pk.idx, meta: { credentialId, rpId, publicKeyX: bytesToHex(pk.x), publicKeyY: bytesToHex(pk.y) } };
}
const accountData = (acct) => (acct && acct.data && acct.data.data) || (acct && acct.data) || new Uint8Array();

// One passkey-approved call: the passkey signs a challenge over the wallet
// nonce, every account, and the target instruction (program index + bytes);
// the manager verifies it and executes the target with the wallet vouched
// for. `sign(challenge)` returns the WebAuthn assertion (what
// @thru/passkey/web's signWithPasskey returns). `makeTarget(ctx)` gets the
// account context and returns { programIdx, instructionData }.
async function passkeyValidate(client, { walletAddress, authIdx = 0, payer, readWrite = [], readOnly = [], makeTarget, sign, onUpdate }) {
  const ctx = PM.buildAccountContext({ walletAddress, readWriteAccounts: readWrite, readOnlyAccounts: readOnly, feePayerAddress: payer.address, programAddress: PASSKEY_MANAGER });
  const target = makeTarget(ctx);
  const nonce = await PM.fetchWalletNonce(client, walletAddress);
  const challenge = await PM.createValidateChallenge(nonce, ctx.accountAddresses, ctx.walletAccountIdx, authIdx, target);
  const a = await sign(challenge);
  const validateIx = PM.encodeValidateInstruction({
    walletAccountIdx: ctx.walletAccountIdx, authIdx, targetInstruction: target,
    signatureR: a.signatureR, signatureS: PM.normalizeLowS(a.signatureS),
    authenticatorData: a.authenticatorData, clientDataJSON: a.clientDataJSON,
  });
  const txn = await client.transactions.build({
    feePayer: { publicKey: payer.publicKey }, program: PASSKEY_MANAGER, instructionData: validateIx,
    accounts: { readWrite: ctx.readWriteAddresses, readOnly: ctx.readOnlyAddresses },
    header: { fee: 0n, ...UNITS.call, expiryAfter: 100 },
  });
  await txn.sign(payer.privateKey);
  const raw = txn.toWire();
  const last = await track(client, raw, onUpdate);
  return settle(client, last, fmtSignature(raw.slice(raw.length - 64)));
}

// Submit through the passkey wallet: the passkey approves exactly this
// instruction — puzzle, names, machine — and the record is credited to the
// wallet, nothing else.
export async function submitViaPasskey(client, { meta, walletAddress, authIdx = 0, payer, puzzleId, machineBytes, name, user, sign, program = NETWORKS.betanet.program, onUpdate }) {
  if (!walletAddress) walletAddress = await passkeyWalletAddress(meta);
  const ix = encodeSubmission(puzzleId, machineBytes, { name, user });
  const verifier = Pubkey.from(program).toBytes();
  const escrow = Pubkey.from(escrowAddress(puzzleId, program)).toBytes();
  // INIT is permissionless: the paying key creates the escrow if the puzzle has none
  await escrowReady(client, { puzzleId, program, init: () => initEscrow(client, { wallet: payer, puzzleId, program, onUpdate }) });
  return passkeyValidate(client, {
    walletAddress, authIdx, payer, readWrite: [escrow], readOnly: [verifier], sign, onUpdate,
    makeTarget: (ctx) => ({ programIdx: ctx.getAccountIndex(verifier), instructionData: ix }),
  });
}

// Move native tokens out of the passkey wallet (winnings → the player's Thru
// wallet, say). The target is the manager's own TRANSFER, approved by the
// passkey like any other target.
export async function passkeyTransfer(client, { meta, walletAddress, authIdx = 0, payer, to, amount, sign, onUpdate }) {
  if (!walletAddress) walletAddress = await passkeyWalletAddress(meta);
  const toBytes = Pubkey.from(to).toBytes();
  const manager = Pubkey.from(PASSKEY_MANAGER).toBytes();
  const r = await passkeyValidate(client, {
    walletAddress, authIdx, payer, readWrite: [toBytes], sign, onUpdate,
    makeTarget: (ctx) => ({
      programIdx: ctx.getAccountIndex(manager),
      instructionData: PM.encodeTransferInstruction({ walletAccountIdx: ctx.walletAccountIdx, toAccountIdx: ctx.getAccountIndex(toBytes), amount: BigInt(amount) }),
    }),
  });
  return { signature: r.signature, computeUnits: r.computeUnits };
}

// native balance of any account (0n if it does not exist)
export async function balanceOf(client, address) {
  try {
    const a = await client.accounts.get(address);
    const b = a && (a.balance ?? (a.meta && a.meta.balance));
    return b === undefined || b === null ? 0n : BigInt(b);
  } catch (e) {
    if (/not found|NotFound|does not exist/i.test(String(e && e.message || e))) return 0n;
    throw e;
  }
}

export const passkeySeal = submitViaPasskey;   // older name

// ---- Thru wallet (@thru/wallet, the hosted wallet at app.tid.sh) ----
// The wallet owns the fee payer, the account list, headers and nonces; we hand
// it an intent (our program + instruction) and get back a signed raw
// transaction to send. The wallet routes through its passkey manager, so the
// selected wallet account is what the verifier sees vouched for — the solver.
// `signIntent(intent) -> base64 raw transaction` is the wallet's signTransaction.
export const bytesToBase64 = (b) => PM.bytesToBase64(b);
export async function submitViaWallet(client, { signIntent, walletAddress, puzzleId, machineBytes, name, user, puzzleName, program = NETWORKS.betanet.program, onUpdate }) {
  // a puzzle with no escrow account yet: the wallet signs an INIT first (one
  // program call per transaction, so it cannot ride in the SUBMIT itself)
  await escrowReady(client, { puzzleId, program, init: async () => {
    const address = escrowAddress(puzzleId, program);
    const raw = await signIntent({
      walletAddress, programAddress: program,
      instructionData: bytesToBase64(encodeInit(puzzleId, await creationProof(client, address))),
      readWriteAddresses: [address], readOnlyAddresses: [],
      stateUnits: UNITS.open.stateUnits,       // creates the 80-byte escrow account
      // (the wallet intent API, @thru/wallet 0.4.1, takes no compute or memory
      // units: the wallet sets those itself)
      review: { appName: 'Great Work!', programAddress: program, instruction: 'Set up the prize escrow account for ' + (puzzleName || 'this puzzle') + ' (once per puzzle; it holds nothing)' },
    });
    const bytes = typeof raw === 'string' ? base64ToBytesStd(raw) : raw;
    const last = await track(client, bytes, onUpdate);
    const r = last && last.executionResult;
    if (!r) throw new Error('escrow set-up timed out');
    if (r.vmError !== 0) { const err = new Error(describeRevert(Number(r.userErrorCode))); err.code = Number(r.userErrorCode); throw err; }
  } });
  const ix = encodeSubmission(puzzleId, machineBytes, { name, user });
  const intent = {
    walletAddress,
    programAddress: program,
    instructionData: bytesToBase64(ix),
    readWriteAddresses: [escrowAddress(puzzleId, program)],
    readOnlyAddresses: [],
    stateUnits: 0,              // SUBMIT grows nothing (the wallet's default is 1). Compute and memory are the
                                // wallet's call: its intent has no field for them (SUBMIT used ~10.3M CU on chain)
    review: {
      appName: 'Great Work!',
      programAddress: program,
      instruction: 'Submit ' + (name ? '“' + cleanName(name, NAME_MAX) + '”' : 'a solution') + (puzzleName ? ' for ' + puzzleName : '') + ' to the on-chain record',
    },
  };
  const rawB64 = await signIntent(intent);
  const raw = typeof rawB64 === 'string' ? base64ToBytesStd(rawB64) : rawB64;
  const last = await track(client, raw, onUpdate);
  return settle(client, last, fmtSignature(raw.slice(raw.length - 64)));
}
const base64ToBytesStd = (s) => {
  const norm = s.replace(/-/g, '+').replace(/_/g, '/');
  if (typeof atob === 'function') { const bin = atob(norm); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; }
  return Uint8Array.from(Buffer.from(norm, 'base64'));
};
export const base64UrlToBytes = (s) => PM.base64UrlToBytes(s);
export const bytesToBase64Url = (b) => PM.bytesToBase64Url(b);

// ---- leaderboard: the program's event log ----
// Every event the program ever emitted, all pages: the RPC serves 50 per page
// by default, and a leaderboard that read only the first page would silently
// drop every sealed solution after the 50th.
export const EVENT_PAGE = 500, EVENT_PAGES_MAX = 400;
export async function listProgramEvents(client, { program = NETWORKS.betanet.program } = {}) {
  const filter = new Filter({
    expression: `event.program.value == params.address && event.slot >= ${NETWORKS.betanet.fromSlot}u`,
    params: { address: FilterParamValue.taPubkey(program) },
  });
  const all = [];
  let token;
  for (let i = 0; i < EVENT_PAGES_MAX; i++) {
    const res = await client.events.list({ filter, page: new PageRequest(token ? { pageSize: EVENT_PAGE, pageToken: token } : { pageSize: EVENT_PAGE }) });
    for (const ev of res.events || []) all.push(ev);
    token = res.page && res.page.nextPageToken;
    if (!token) return all;
  }
  throw new Error('the event log is longer than ' + EVENT_PAGE * EVENT_PAGES_MAX + ' events; refusing a partial leaderboard');
}

export async function fetchScores(client, { program = NETWORKS.betanet.program, puzzleId, fromSlot = NETWORKS.betanet.fromSlot } = {}) {
  const out = [];
  for (const ev of await listProgramEvents(client, { program })) {
    const s = parseScoreEvent(ev.payload);
    if (!s) continue;
    if (puzzleId !== undefined && s.puzzle !== puzzleId) continue;
    s.slot = ev.slot === undefined ? null : BigInt(ev.slot);
    if (fromSlot && s.slot !== null && s.slot < fromSlot) continue;
    s.eventId = ev.id;
    s.signature = fmtSignature(ev.transactionSignature);
    out.push(s);
  }
  return out;
}

// one row per distinct solution (puzzle + machine bytes), credited to whoever
// submitted it FIRST — a copy of an existing solution earns nothing; lower sum
// wins, earlier slot breaks ties.
export function rankScores(scores) {
  const seen = new Map();
  for (const s of scores) {
    const k = s.puzzle + ':' + bytesToHex(s.machine);
    const b = seen.get(k);
    if (!b || (s.slot !== null && b.slot !== null && s.slot < b.slot)) seen.set(k, s);
  }
  const cmpSlot = (a, b) => (a.slot === null || b.slot === null) ? 0 : (a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : 0);
  return [...seen.values()].sort((a, b) => a.puzzle - b.puzzle || a.sum - b.sum || cmpSlot(a, b));
}

// ---- prize escrow (SPEC §13; layout in FORMAT.md, rules in contract/gw_escrow.c) ----
export const ESCROW_MAGIC = 'GWE2', ESCROW_EVENT_MAGIC = 'GW!E';
export const ESCROW_SZ = 80, ESCROW_EVENT_SZ = 96;
export const NO_SUM = 0xFFFFFFFF;                   // no bar / no sum seen yet
export const FUSE_30D = 2592000;                    // seconds
export const FUSE_MIN = 600, FUSE_MAX = 2592000;    // what OPEN accepts: 10 minutes .. 30 days
export const IX_OPEN = 0x10, IX_CLAIM = 0x11, IX_INIT = 0x12;
export const ESCROW_EVENT_KINDS = { 1: 'opened', 2: 'crowned', 3: 'paid', 4: 'unpaid', 5: 'initialized' };
export const EOA_PROGRAM = EOA_PROGRAM_ID;          // the native-transfer program (@thru/sdk)

// "gw-escrow", zero padding, puzzle id in the last byte
export function escrowSeed(puzzleId) {
  const seed = new Uint8Array(32);
  seed.set(utf8('gw-escrow'));
  seed[31] = puzzleId;
  return seed;
}
export function escrowAddress(puzzleId, program = NETWORKS.betanet.program) {
  return deriveProgramAddress({ programAddress: program, seed: escrowSeed(puzzleId) }).address;
}

// account data -> the crown; null unless it is a well-formed escrow (for `puzzleId`, if given)
export function parseEscrow(data, puzzleId) {
  if (!data || data.length < ESCROW_SZ) return null;
  if (String.fromCharCode(data[0], data[1], data[2], data[3]) !== ESCROW_MAGIC) return null;
  if (puzzleId !== undefined && data[4] !== puzzleId) return null;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const flags = data[5];
  const hasChampion = !!(flags & 1);
  return {
    puzzle: data[4],
    hasChampion,
    settled: !!(flags & 2),
    unpaid: !!(flags & 4),                          // settled without a transfer: the champion's account could not receive
    sumToBeat: dv.getUint32(8, true),               // this round: champion's sum, else its opening bar
    fuseSeconds: dv.getUint32(12, true),
    fuseEndNs: dv.getBigUint64(16, true),           // burns out (crowned) / bar lapses (not yet)
    slot: dv.getBigUint64(24, true),
    round: dv.getUint32(32, true),                  // 0: idle (INIT, never opened)
    best: dv.getUint32(36, true),                   // lowest sum the escrow has ever seen (NO_SUM: none)
    totalPaid: dv.getBigUint64(40, true),           // over every round, this one included
    champion: hasChampion ? Pubkey.from(data.slice(48, 80)).toThruFmt() : null,
  };
}

export function parseEscrowEvent(payload) {
  if (!payload || payload.length !== ESCROW_EVENT_SZ) return null;
  if (String.fromCharCode(payload[0], payload[1], payload[2], payload[3]) !== ESCROW_EVENT_MAGIC) return null;
  const escrow = parseEscrow(payload.slice(16), payload[5]);
  if (!escrow) return null;
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return { kind: ESCROW_EVENT_KINDS[payload[4]] || 'unknown', puzzle: payload[5], amount: dv.getBigUint64(8, true), escrow };
}

/* Where an escrow stands at block time `nowNs` (BigInt ns; the local clock
 * stands in for the chain's, so treat the edges as approximate — the program
 * decides):
 *   none     no escrow account: nothing can be sealed or deposited until someone
 *            INITs (or opens) it — the client does so before a first submission
 *   idle     the account exists (INIT) but no round has been opened: anyone may open one
 *   open     no champion yet; the first machine beating the bar takes the crown
 *   lapsed   no champion and the bar has lapsed: still winnable, and anyone may reopen
 *   burning  a champion holds the crown; a strictly better sum resets the fuse
 *   won      the fuse is out: the crown is frozen, anyone may trigger the payout
 *   settled  paid out; anyone may open the puzzle's next escrow */
export function escrowPhase(escrow, nowNs) {
  if (!escrow) return 'none';
  if (escrow.round === 0) return 'idle';
  if (escrow.settled) return 'settled';
  if (!escrow.hasChampion) return nowNs >= escrow.fuseEndNs ? 'lapsed' : 'open';
  return nowNs >= escrow.fuseEndNs ? 'won' : 'burning';
}
export const nowNs = () => BigInt(Date.now()) * 1000000n;
export const canReopen = (phase) => phase === 'none' || phase === 'idle' || phase === 'settled' || phase === 'lapsed';
// a deposit only makes sense while a round is contested: before an escrow exists a
// transfer to its address fails (it cannot create the account), and money sent to
// a lapsed, won or settled round goes to whoever wins the round after (or, won: to
// the champion already decided)
export const canDeposit = (phase) => phase === 'open' || phase === 'burning';

const accountFlags = (acct) => (acct && acct.meta && acct.meta.flags) || (acct && acct.flags) || {};
const accountOwner = (acct) => {
  const o = acct && ((acct.meta && acct.meta.owner) || acct.owner);
  if (!o) return null;
  try { return Pubkey.from(o.value || o).toThruFmt(); } catch (e) { return null; }
};

// { address, exists, balance, escrow (parsed, or null when absent or not a valid
//   escrow of `program`), owner, uncompressable, compressed, blockTimeNs }
export async function fetchEscrow(client, { puzzleId, program = NETWORKS.betanet.program }) {
  const address = escrowAddress(puzzleId, program);
  let acct = null;
  try { acct = await client.accounts.get(address); }
  catch (e) { if (!/not found|NotFound|does not exist/i.test(String(e && e.message || e))) throw e; }
  // absent: never created, or compressed (the runtime shows both alike; any
  // third party may compress an idle account). The compression module tells
  // them apart from the archive.
  if (!acct) return { address, exists: false, balance: 0n, escrow: null, compressed: await isCompressed(client, address) };
  const b = acct.balance ?? (acct.meta && acct.meta.balance);
  const owner = accountOwner(acct), flags = accountFlags(acct);
  const ours = owner === null || owner === Pubkey.from(program).toThruFmt();
  return {
    address, exists: true, owner,
    balance: b === undefined || b === null ? 0n : BigInt(b),
    escrow: ours ? parseEscrow(accountData(acct), puzzleId) : null,
    uncompressable: !!flags.isUncompressable,
    compressed: !!flags.isCompressed,
    blockTimeNs: acct.versionContext && acct.versionContext.blockTimestampNs,
  };
}

// true: archived (compressed); false: active or never existed; null: cannot tell
export async function isCompressed(client, address) {
  if (!client.compression || !client.compression.getAccountStatuses) return null;
  try {
    const [st] = await client.compression.getAccountStatuses({ accounts: [address] });
    return st ? st.status === 'COMPRESSED' : null;
  } catch (e) { return null; }
}

// Decompress accounts (anyone may; the key pays): the escrow before anything on its
// puzzle, or a champion's account before its CLAIM. Returns the SDK's per-account outcome.
export async function decompressAccounts(client, { wallet, accounts }) {
  if (!client.compression || !client.compression.decompressAccounts) throw new Error('this SDK has no decompression');
  // The SDK's default fee for a raw-key payer is 1, and a fresh key has
  // no balance (fees are 0 there), so that default fails with -509.
  const r = await client.compression.decompressAccounts({ accounts, fee: 0n, feePayer: { publicKey: wallet.publicKey, privateKey: wallet.privateKey } });
  return r.accounts;
}

export function checkFuse(fuseSeconds) {
  fuseSeconds = Number(fuseSeconds);
  if (!Number.isInteger(fuseSeconds) || fuseSeconds < FUSE_MIN || fuseSeconds > FUSE_MAX)
    throw new Error('the fuse must be 10 minutes to 30 days (' + FUSE_MIN + '..' + FUSE_MAX + ' s)');
  return fuseSeconds;
}

/* OPEN: u8 0x10 | u8 puzzle | u32 fuse seconds | u16 proof length | state proof
   (first open only) | bar machine (codec v2 bytes; none = no bar). The bar is a
   machine the program verifies and seals, never a bare number. */
export function encodeOpen(puzzleId, { fuseSeconds = FUSE_30D, barMachine = null, proof = null } = {}) {
  fuseSeconds = checkFuse(fuseSeconds);
  const p = proof || new Uint8Array(), m = barMachine || new Uint8Array();
  if (p.length > 0xFFFF) throw new Error('state proof too long');
  const out = new Uint8Array(8 + p.length + m.length);
  const dv = new DataView(out.buffer);
  out[0] = IX_OPEN; out[1] = puzzleId;
  dv.setUint32(2, fuseSeconds, true); dv.setUint16(6, p.length, true);
  out.set(p, 8); out.set(m, 8 + p.length);
  return out;
}
export const encodeClaim = (puzzleId) => Uint8Array.of(IX_CLAIM, puzzleId);
// INIT: u8 0x12 | u8 puzzle | state proof of the escrow account's absence
export function encodeInit(puzzleId, proof) {
  if (!proof || !proof.length) throw new Error('INIT needs a state proof');
  const out = new Uint8Array(2 + proof.length);
  out[0] = IX_INIT; out[1] = puzzleId; out.set(proof, 2);
  return out;
}
async function creationProof(client, address) {
  const p = await client.proofs.generate({ address, proofType: 1 });
  if (!p.proof || !p.proof.length) throw new Error('no state proof for the new escrow account');
  return p.proof;
}

/* Before a SUBMIT: the program refuses one while the puzzle's escrow account is
   absent (0x13: so its best sees every score) or compressed (0x12). Absent:
   run `init` (anyone may create it). Compressed: say so — anyone may decompress
   it, but that is a job for the Thru CLI or wallet, not this client. */
export async function escrowReady(client, { puzzleId, program = NETWORKS.betanet.program, init }) {
  const st = await fetchEscrow(client, { puzzleId, program });
  if (st.compressed) {
    const err = new Error("this puzzle's escrow account " + st.address + ' was compressed after a quiet spell: it has to be decompressed (anyone may: `node client/escrow.js <puzzle> decompress`), then submit again — nothing in it is lost');
    err.code = 0x12; throw err;
  }
  if (!st.exists && init) { await init(); return { initialized: true, address: st.address }; }
  return { initialized: false, address: st.address };
}

// INIT — anyone may: creates the puzzle's escrow account, idle (no round, no pot).
// A no-op when it already exists.
export async function initEscrow(client, { wallet, puzzleId, program = NETWORKS.betanet.program, onUpdate }) {
  const address = escrowAddress(puzzleId, program);
  if (await accountExists(client, address)) return { created: false, address };
  const proof = await creationProof(client, address);
  const r = await sendDirect(client, { wallet, program, instructionData: encodeInit(puzzleId, proof), readWrite: [address], units: UNITS.open, onUpdate });
  return { ...r, created: true, address };
}

async function sendDirect(client, { wallet, program, instructionData, readWrite = [], units = UNITS.call, onUpdate }) {
  const built = await client.transactions.buildAndSign({
    feePayer: { publicKey: wallet.publicKey, privateKey: wallet.privateKey },
    program, instructionData,
    accounts: readWrite.length ? { readWrite } : undefined,
    header: { fee: 0n, ...units, expiryAfter: 100 },
  });
  const signature = fmtSignature(built.signature);
  const last = await track(client, built.rawTransaction, onUpdate);
  const r = last && last.executionResult;
  if (!r) throw new Error('timed out waiting for execution');
  if (r.vmError !== 0) {
    const code = Number(r.userErrorCode);
    const err = new Error(describeRevert(code));
    err.code = code; err.vmError = r.vmError; err.signature = signature;
    throw err;
  }
  return { signature, computeUnits: r.consumedComputeUnits };
}

/* OPEN — anyone may: the payer key signs and pays, and gains nothing by it.
   `bar` is 'record' (the default: the puzzle's best sealed machine, so a copy
   of the leader cannot take the pot), 'none' (no bar of the opener's own), or
   machine bytes. Either way the program makes the round's sum to beat
   min(bar, best): never a sum the escrow has already seen. The first open
   carries a state proof of the account's absence. */
export async function openEscrow(client, { wallet, puzzleId, fuseSeconds = FUSE_30D, bar = 'record', program = NETWORKS.betanet.program, onUpdate }) {
  fuseSeconds = checkFuse(fuseSeconds);
  const address = escrowAddress(puzzleId, program);
  let barMachine = null, barSum = NO_SUM;
  if (bar === 'record') {
    const rec = await recordEntry(client, { puzzleId, program });
    if (rec) { barMachine = rec.machine; barSum = rec.sum; }
  } else if (bar instanceof Uint8Array) barMachine = bar;
  else if (bar !== 'none' && bar !== null && bar !== undefined) throw new Error('bar: "record", "none" or machine bytes');
  let proof = null;
  if (!(await accountExists(client, address))) {
    const p = await client.proofs.generate({ address, proofType: 1 });
    if (!p.proof || !p.proof.length) throw new Error('no state proof for the new escrow account');
    proof = p.proof;
  }
  const r = await sendDirect(client, {
    wallet, program, instructionData: encodeOpen(puzzleId, { fuseSeconds, barMachine, proof }), readWrite: [address],
    units: proof ? UNITS.open : UNITS.call, onUpdate,
  });
  return { ...r, address, bar: barSum };
}

// CLAIM — anyone may, once the fuse is out; the program pays the champion, never the caller
export async function claimEscrow(client, { wallet, puzzleId, program = NETWORKS.betanet.program, onUpdate }) {
  const { address, escrow } = await fetchEscrow(client, { puzzleId, program });
  if (!escrow) throw new Error('this puzzle has no escrow');
  if (!escrow.champion) throw new Error('nobody holds the crown yet');
  // a champion account that reads as absent was most likely compressed: the program
  // waits (0x12) until it is decompressed, so say so before sending anything
  if (!(await accountExists(client, escrow.champion)) && (await isCompressed(client, escrow.champion)) === true) {
    const err = new Error("the champion's account " + escrow.champion + ' is compressed (or missing): decompress it (anyone may: `node client/escrow.js <puzzle> decompress`), then claim');
    err.code = 0x12; throw err;
  }
  const readWrite = [address];
  if (escrow.champion !== wallet.address) readWrite.push(escrow.champion);
  const r = await sendDirect(client, { wallet, program, instructionData: encodeClaim(puzzleId), readWrite, onUpdate });
  return { ...r, champion: escrow.champion };
}

// a deposit is a plain native transfer to the escrow address (EOA program TRANSFER:
// u32 tag 1 | u64 amount | u16 from idx | u16 to idx, rpc/abi/type-library/tn_eoa_program.abi.yaml)
export function encodeEoaTransfer(amount, fromIdx, toIdx) {
  const out = new Uint8Array(16), dv = new DataView(out.buffer);
  dv.setUint32(0, 1, true); dv.setBigUint64(4, BigInt(amount), true);
  dv.setUint16(12, fromIdx, true); dv.setUint16(14, toIdx, true);
  return out;
}
// refuse to send money anywhere but a contested round (see canDeposit); `force`
// skips the check (the program never sees a deposit, so it cannot refuse one)
async function depositCheck(client, puzzleId, program, force) {
  if (force) return;
  const st = await fetchEscrow(client, { puzzleId, program });
  const phase = escrowPhase(st.escrow, nowNs());
  if (!st.exists) throw new Error(st.compressed ? 'this escrow account is compressed: decompress it first' : 'this puzzle has no escrow yet: open one first (a transfer cannot create it)');
  if (!st.escrow) throw new Error('the escrow account is unreadable: not depositing');
  if (!canDeposit(phase)) throw new Error('this escrow round is ' + phase + ': a deposit now would not go to its winner — deposit once a round is open');
}
export async function depositToEscrow(client, { wallet, puzzleId, amount, program = NETWORKS.betanet.program, force = false, onUpdate }) {
  await depositCheck(client, puzzleId, program, force);
  const to = escrowAddress(puzzleId, program);
  return sendDirect(client, {
    wallet, program: EOA_PROGRAM, readWrite: [to], onUpdate,
    instructionData: async (ctx) => encodeEoaTransfer(amount, ctx.getAccountIndex(wallet.address), ctx.getAccountIndex(to)),
  });
}
// ...or from a passkey wallet (its winnings, say), approved by the passkey
export async function depositViaPasskey(client, { puzzleId, program = NETWORKS.betanet.program, force = false, ...rest }) {
  await depositCheck(client, puzzleId, program, force);
  return passkeyTransfer(client, { ...rest, to: escrowAddress(puzzleId, program) });
}

// the puzzle's current record: its best sealed solution (lowest sum, earliest
// first), or null if none
export async function recordEntry(client, { puzzleId, program = NETWORKS.betanet.program, fromSlot }) {
  const scores = await fetchScores(client, { program, puzzleId, ...(fromSlot !== undefined ? { fromSlot } : {}) });
  return rankScores(scores)[0] || null;
}
// ...and its sum (NO_SUM if none)
export async function recordSum(client, opts) {
  const r = await recordEntry(client, opts);
  return r ? r.sum : NO_SUM;
}

// the escrow's history: GW!E events (opened / crowned / paid), oldest first
export async function fetchEscrowEvents(client, { program = NETWORKS.betanet.program, puzzleId } = {}) {
  const out = [];
  for (const ev of await listProgramEvents(client, { program })) {
    const e = parseEscrowEvent(ev.payload);
    if (!e || (puzzleId !== undefined && e.puzzle !== puzzleId)) continue;
    e.slot = ev.slot === undefined ? null : BigInt(ev.slot);
    e.signature = fmtSignature(ev.transactionSignature);
    out.push(e);
  }
  return out;
}
