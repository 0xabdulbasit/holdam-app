/* global StellarSdk, HoldAm */
const S = window.StellarSdk, $ = id => document.getElementById(id);
const EXPLORER = 'https://stellar.expert/explorer/testnet/';
const ROLES = HoldAm.ROLES, net = { fee: '1000', networkPassphrase: S && S.Networks.TESTNET };
const core = S && HoldAm.create(S), server = S && new S.Horizon.Server('https://horizon-testnet.stellar.org');
let step = 0, kind = 'Release', order, escrow;
const pairs = {};

function note(text, hash) {
  const li = document.createElement('li');
  li.textContent = text + ' ';
  if (hash) li.append(Object.assign(document.createElement('a'), { textContent: 'Verify this receipt', href: EXPLORER + 'tx/' + hash, target: '_blank', rel: 'noopener' }));
  $('story').append(li);
  li.scrollIntoView({ block: 'nearest' });
}
const state = (status, approved = []) => {
  $('state').textContent = status;
  ROLES.forEach(r => $('d' + r).classList.toggle('on', approved.includes(r)));
};
async function fund(pair) {
  const r = await fetch('https://friendbot.stellar.org/?addr=' + pair.publicKey());
  if (!r.ok) throw new Error('Test money is unavailable. Wait a minute and tap again.');
}
async function build(ops) {
  const tb = new S.TransactionBuilder(await server.loadAccount(pairs.Buyer.publicKey()), net);
  ops.forEach(o => tb.addOperation(o));
  return tb.setTimeout(120).build();
}

const steps = [
  ['1. Create the order', 'On this phone', async () => {
    pairs.Buyer = S.Keypair.random();
    state('Draft');
    note('Buyer wants a smartphone for ₦250,000 from an unfamiliar Instagram vendor. Nothing is on the blockchain yet.');
  }],
  ['2. Seller joins', 'On this phone', async () => {
    pairs.Seller = S.Keypair.random();
    note('A demo key for the seller: ' + pairs.Seller.publicKey().slice(0, 8) + '…');
  }],
  ['3. Referee joins', 'On this phone', async () => {
    pairs.Referee = S.Keypair.random();
    state('Ready to lock');
    note('A demo referee key is added. One phone is standing in for three people.');
  }],
  ['4. Buyer locks ₦250,000', 'LIVE testnet', async () => {
    await fund(pairs.Buyer); await fund(pairs.Seller);
    escrow = S.Keypair.random();
    const open = await build([S.Operation.createAccount({ destination: escrow.publicKey(), startingBalance: String(500 + HoldAm.RESERVE) })]);
    open.sign(pairs.Buyer); await server.submitTransaction(open);
    const draft = { item: 'Smartphone from Instagram vendor', naira: 250000, amount: 500, escrow: escrow.publicKey(),
      keys: Object.fromEntries(ROLES.map(r => [r, pairs[r].publicKey()])),
      sequence: (await server.loadAccount(escrow.publicKey())).sequence, deadline: Math.floor(Date.now() / 1000) + 86400 };
    const source = draft.escrow;
    const lock = await build([...ROLES.map(r => S.Operation.setOptions({ source, signer: { ed25519PublicKey: draft.keys[r], weight: 1 } })),
      S.Operation.setOptions({ source, signer: { preAuthTx: core.timeoutRefund(draft).hash(), weight: 2 } }),
      S.Operation.setOptions({ source, masterWeight: 0, lowThreshold: 2, medThreshold: 2, highThreshold: 2 })]);
    lock.sign(pairs.Buyer, escrow);
    const result = await server.submitTransaction(lock);
    order = draft; state('Locked');
    note('500 test coins (₦250,000 at a made-up demo rate) are locked. Two of three must approve. After 24 hours the buyer’s refund can be sent.', result.hash);
  }],
  ['5. Check it is funded', 'LIVE testnet', async () => {
    if (!core.verify(order, await server.loadAccount(order.escrow))) throw new Error('The lock does not match the order.');
    state('Funded');
    note('Read back from Stellar: the amount and the 2-of-3 rule match.');
  }],
  ['6. Seller tries to take it alone', 'LIVE testnet', async () => {
    const tx = core.ending(order, 'Release'); tx.sign(pairs.Seller);
    try { await server.submitTransaction(tx); }
    catch (e) {
      if (e.response?.data?.extras?.result_codes?.transaction !== 'tx_bad_auth') throw e;
      state('Funded: 1 of 2 approvals is not enough', ['Seller']);
      note('Stellar rejected it (tx_bad_auth). The money did not move.');
      return;
    }
    throw new Error('Unexpected: one signature was accepted.');
  }],
  ['7. Two people approve', 'LIVE testnet', async () => {
    const second = kind === 'Release' ? 'Seller' : 'Referee';
    const tx = core.ending(order, kind); tx.sign(pairs.Buyer, pairs[second]);
    state('Sending', ['Buyer', second]);
    const result = await server.submitTransaction(tx);
    state(kind === 'Release' ? 'Completed: seller paid' : 'Completed: buyer refunded', ['Buyer', second]);
    note('Buyer and ' + second + ' approved. ' + (kind === 'Release' ? 'The phone arrived as described, so the seller is paid.' : 'The wrong phone arrived, so the money returns to the buyer.'), result.hash);
  }],
  ['8. Verify independently', 'LIVE testnet', async () => {
    note('Open any receipt above on Stellar Expert, a website HoldAm does not run. The full escrow history: ' + EXPLORER + 'account/' + order.escrow);
  }]
];

function paint() {
  const s = steps[step];
  $('next').textContent = s ? s[0] : 'Run again';
  $('where').textContent = s ? s[1] : 'Demo complete';
  $('choice').hidden = step !== 6;
}
$('next').onclick = async () => {
  if (!steps[step]) { location.reload(); return; }
  $('next').disabled = true; $('next').textContent = 'Working…'; $('error').textContent = '';
  kind = $('outcome').value;
  try { await steps[step][2](); step++; }
  catch (e) { $('error').textContent = (e.message || 'Network problem') + ' Tap the button to try this step again.'; }
  $('next').disabled = false; paint();
};
if (S) paint(); else $('error').textContent = 'Could not load the Stellar library. Check your connection and reload.';
