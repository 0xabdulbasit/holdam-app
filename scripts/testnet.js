// Real testnet checks. Run: npm install @stellar/stellar-sdk && node scripts/testnet.js
const S = require('@stellar/stellar-sdk');
const { create, ROLES, RESERVE } = require('../core.js');
const core = create(S), server = new S.Horizon.Server('https://horizon-testnet.stellar.org');
const net = { fee: '1000', networkPassphrase: S.Networks.TESTNET };
let failed = 0;
const report = (ok, name, note) => { if (!ok) failed++; console.log(ok ? 'PASS' : 'FAIL', name, note || ''); };
const rejected = async (name, tx, code) => {
  try { await server.submitTransaction(tx); report(false, name, 'was accepted'); }
  catch (e) { const got = e.response?.data?.extras?.result_codes?.transaction; report(got === code, name, got || e.message); }
};
const fund = async k => { const r = await fetch('https://friendbot.stellar.org/?addr=' + k.publicKey()); if (!r.ok) throw new Error('friendbot failed'); };

async function lock(wait) {
  const pairs = Object.fromEntries(ROLES.map(r => [r, S.Keypair.random()])), escrow = S.Keypair.random();
  await fund(pairs.Buyer); await fund(pairs.Seller);
  const build = async ops => { const tb = new S.TransactionBuilder(await server.loadAccount(pairs.Buyer.publicKey()), net); ops.forEach(o => tb.addOperation(o)); return tb.setTimeout(120).build(); };
  const open = await build([S.Operation.createAccount({ destination: escrow.publicKey(), startingBalance: String(10 + RESERVE) })]);
  open.sign(pairs.Buyer); await server.submitTransaction(open);
  const order = { item: 'test', naira: 5000, amount: 10, escrow: escrow.publicKey(),
    keys: Object.fromEntries(ROLES.map(r => [r, pairs[r].publicKey()])),
    sequence: (await server.loadAccount(escrow.publicKey())).sequence,
    deadline: Math.floor(Date.now() / 1000) + wait };
  const source = order.escrow;
  const tx = await build([...ROLES.map(r => S.Operation.setOptions({ source, signer: { ed25519PublicKey: order.keys[r], weight: 1 } })),
    S.Operation.setOptions({ source, signer: { preAuthTx: core.timeoutRefund(order).hash(), weight: 2 } }),
    S.Operation.setOptions({ source, masterWeight: 0, lowThreshold: 2, medThreshold: 2, highThreshold: 2 })]);
  tx.sign(pairs.Buyer, escrow);
  console.log('Lock hash', (await server.submitTransaction(tx)).hash);
  report(core.verify(order, await server.loadAccount(source)), 'lock matches the order');
  return { order, pairs };
}

(async () => {
  const { order, pairs } = await lock(600);
  for (const r of ROLES) for (const kind of ['Release', 'Refund']) {
    const tx = core.ending(order, kind); tx.sign(pairs[r]);
    await rejected(`${r} alone cannot ${kind}`, tx, 'tx_bad_auth');
  }
  await rejected('refund before the deadline', core.timeoutRefund(order), 'tx_too_early');
  const pay = core.ending(order, 'Release'); pay.sign(pairs.Buyer, pairs.Seller);
  console.log('Release hash', (await server.submitTransaction(pay)).hash);
  report(true, 'two approvals pay the seller');
  const read = async o => core.closing(o, (await server.transactions().forAccount(o.escrow).order('desc').call()).records);
  report((await read(order))?.by.join() === 'Buyer,Seller', 'ledger shows Buyer and Seller signed');
  const balance = async () => (await server.loadAccount(order.keys.Seller)).balances[0].balance;
  const before = await balance();
  try { await server.submitTransaction(pay); } catch { /* either answer is fine */ }
  report(before === await balance(), 'resending does not pay twice');

  const other = await lock(600), back = core.ending(other.order, 'Refund');
  back.sign(other.pairs.Buyer, other.pairs.Referee); await server.submitTransaction(back);
  report((await read(other.order))?.by.join() === 'Buyer,Referee', 'two approvals refund the buyer');
  const late = await lock(60);
  console.log('Waiting 75s for the deadline...');
  await new Promise(r => setTimeout(r, 75000));
  console.log('Refund hash', (await server.submitTransaction(core.timeoutRefund(late.order))).hash);
  report((await read(late.order))?.by.length === 0, 'deadline refund works with no signatures');
  const buyer = S.Keypair.random(), stuck = S.Keypair.random(); await fund(buyer);
  const tb = async (id, op, signer) => { const t = new S.TransactionBuilder(await server.loadAccount(id), net).addOperation(op).setTimeout(60).build(); t.sign(signer); await server.submitTransaction(t); };
  await tb(buyer.publicKey(), S.Operation.createAccount({ destination: stuck.publicKey(), startingBalance: '14' }), buyer);
  report(core.recovery(await server.loadAccount(stuck.publicKey()), stuck.publicKey(), 0) === 'return', 'unlocked funding is detected');
  await tb(stuck.publicKey(), S.Operation.accountMerge({ destination: buyer.publicKey() }), stuck);
  report(true, 'unlocked funding is returned');
  console.log(failed ? failed + ' FAILED' : 'ALL PASSED');
})().catch(e => { console.log('STOPPED', e.response?.data?.extras?.result_codes || e.message); process.exit(1); });
