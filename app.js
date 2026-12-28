/* global StellarSdk, HoldAm */
const { ROLES, RESERVE, encode, decode } = HoldAm;
const EXPLORER = 'https://stellar.expert/explorer/testnet/';
const NAIRA_PER_XLM = 500; // fixed demo rate, not a market price
const $ = id => document.getElementById(id);
let S, server, core;
let keys = {};   // secrets held by THIS device, by public key
let order = null, txs = {}, role = null, busy = false, closed = false, outcome = '';

const store = {
  get: k => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } }
};

function el(tag, text, props = {}) {
  return Object.assign(document.createElement(tag), { textContent: text, ...props });
}
function log(message, hash) {
  if ($('log').textContent === 'Nothing yet.') $('log').textContent = '';
  const row = el('div', message + ' ');
  if (hash) row.append(el('a', 'Receipt', { href: EXPLORER + 'tx/' + hash, target: '_blank', rel: 'noopener' }));
  $('log').prepend(row);
}
function explain(error) {
  const codes = error?.response?.data?.extras?.result_codes;
  if (!codes) return error.message || String(error);
  const all = [codes.transaction, ...(codes.operations || [])];
  if (all.some(c => c.endsWith('bad_auth'))) return 'REJECTED by Stellar: one signature is not enough. The money did not move.';
  if (all.includes('tx_too_early')) return 'REJECTED by Stellar: the refund deadline has not passed yet.';
  return 'Stellar rejected it: ' + all.join(', ');
}

function newKey() {
  const pair = StellarSdk.Keypair.random();
  keys[pair.publicKey()] = pair.secret();
  store.set('holdam-keys', keys);
  return pair;
}
const pairFor = publicKey => S.Keypair.fromSecret(keys[publicKey]);

async function ensureFunded(publicKey) {
  try { await server.loadAccount(publicKey); return; }
  catch (e) { if (e?.response?.status !== 404) throw e; }
  const r = await fetch('https://friendbot.stellar.org/?addr=' + encodeURIComponent(publicKey));
  if (!r.ok) throw new Error('Test money is unavailable right now. Wait a minute and retry.');
}

async function myCode() {
  let code = store.get('holdam-code');
  if (!code || !keys[code]) { code = newKey().publicKey(); store.set('holdam-code', code); }
  await ensureFunded(code);
  $('code').value = code;
  log('Your code is ready. Send it to the buyer.');
}

async function createOrder() {
  const item = $('item').value.trim();
  const naira = Number($('naira').value);
  const amount = Math.round(naira / NAIRA_PER_XLM);
  if (!item) throw new Error('Say what you are buying.');
  if (!Number.isInteger(naira) || naira % NAIRA_PER_XLM || amount < 1 || amount > 5000) throw new Error('Price must be ₦500 to ₦2,500,000, in steps of ₦500.');
  const typed = [$('seller').value.trim(), $('referee').value.trim()];
  if (Boolean(typed[0]) !== Boolean(typed[1])) throw new Error('Enter both codes, or leave both empty for a one-phone demo.');
  if (typed[0] && !typed.every(k => S.StrKey.isValidEd25519PublicKey(k))) throw new Error('A code is not valid.');

  log('Locking the money...');
  const buyer = newKey();
  const people = {
    Buyer: buyer.publicKey(),
    Seller: typed[0] || newKey().publicKey(),
    Referee: typed[1] || newKey().publicKey()
  };
  if (new Set(Object.values(people)).size !== 3) throw new Error('The three people must be different.');
  await ensureFunded(people.Buyer);
  await ensureFunded(people.Seller);

  const escrow = newKey();
  const network = { fee: '1000', networkPassphrase: S.Networks.TESTNET };
  const open = new S.TransactionBuilder(await server.loadAccount(people.Buyer), network)
    .addOperation(S.Operation.createAccount({ destination: escrow.publicKey(), startingBalance: String(amount + RESERVE) }))
    .setTimeout(120).build();
  open.sign(buyer);
  await server.submitTransaction(open);

  const draft = {
    item, naira, amount, keys: people, escrow: escrow.publicKey(),
    sequence: (await server.loadAccount(escrow.publicKey())).sequenceNumber(),
    deadline: Math.floor(Date.now() / 1000) + Number($('wait').value)
  };

  // Sent from the buyer's account, so the escrow sequence number stays unchanged.
  const source = escrow.publicKey();
  const lock = new S.TransactionBuilder(await server.loadAccount(people.Buyer), network);
  ROLES.forEach(r => lock.addOperation(S.Operation.setOptions({ source, signer: { ed25519PublicKey: people[r], weight: 1 } })));
  lock.addOperation(S.Operation.setOptions({ source, signer: { preAuthTx: core.timeoutRefund(draft).hash(), weight: 2 } }));
  lock.addOperation(S.Operation.setOptions({ source, masterWeight: 0, lowThreshold: 2, medThreshold: 2, highThreshold: 2 }));
  const tx = lock.setTimeout(120).build();
  tx.sign(buyer, escrow);
  const result = await server.submitTransaction(tx);

  log('Locked. No single person can move the money.', result.hash);
  location.hash = 'o=' + encode(draft);
  await openOrder();
}

// A closed account keeps its history, so anyone can check how it ended.
async function readOutcome(o) {
  const { records } = await server.operations().forAccount(o.escrow).order('desc').limit(20).call();
  if (records.some(r => r.type === 'payment' && r.from === o.escrow && r.to === o.keys.Seller)) return 'Release';
  if (records.some(r => r.type === 'account_merge' && r.account === o.escrow && r.into === o.keys.Buyer)) return 'Refund';
  return '';
}

const DONE = { Release: 'Seller paid', Refund: 'Buyer refunded' };
const saved = () => store.get('holdam-orders') || [];
const short = k => k.slice(0, 5) + '…' + k.slice(-5);

function show(view) {
  document.querySelectorAll('[data-view]').forEach(n => { n.hidden = n.dataset.view !== view; });
  document.querySelectorAll('nav button').forEach(n => n.setAttribute('aria-current', n.dataset.go === view));
  if (view === 'orders') listOrders();
  if (view === 'wallet') wallet().catch(e => log(explain(e)));
  scrollTo(0, 0);
}
function listOrders() {
  const all = saved(), open = all.filter(x => x.status === 'Active').length;
  $('counts').textContent = `${open} active, ${all.length - open} completed`;
  $('list').replaceChildren(...(all.length ? all.map(x => el('button', `${x.item}, ₦${x.naira.toLocaleString()} (${x.status})`, {
    className: 'alt row', onclick: () => { if (location.hash === '#o=' + x.o) show('order'); else location.hash = 'o=' + x.o; }
  })) : [el('p', 'No orders yet. Protect a payment to start one.')]));
}
function remember() {
  const entry = { o: encode(order), item: order.item, naira: order.naira, escrow: order.escrow, status: closed ? DONE[outcome] || 'Closed' : 'Active' };
  store.set('holdam-orders', [entry, ...saved().filter(x => x.escrow !== entry.escrow)].slice(0, 30));
}
async function wallet() {
  const code = store.get('holdam-code');
  if (!code) { $('balance').textContent = 'No wallet yet.'; return; }
  $('code').value = code;
  const account = await server.loadAccount(code);
  $('balance').textContent = 'Balance: ' + Number(account.balances.find(b => b.asset_type === 'native').balance).toLocaleString() + ' test XLM';
}
async function timeline() {
  try {
    const { records } = await server.transactions().forAccount(order.escrow).order('asc').limit(10).call();
    $('timeline').replaceChildren(...records.map((r, i) => {
      const last = closed && i === records.length - 1;
      const row = el('li', (i === 0 ? 'Escrow created' : last ? DONE[outcome] || 'Closed' : i === 1 ? 'Money locked' : 'Activity') + ', ' + new Date(r.created_at).toLocaleString() + ' ');
      row.append(el('a', short(r.hash), { href: EXPLORER + 'tx/' + r.hash, target: '_blank', rel: 'noopener' }));
      return row;
    }));
  } catch { $('timeline').replaceChildren(el('li', 'Could not load the timeline. Use the Stellar link above.')); }
}

async function openOrder() {
  const params = new URLSearchParams(location.hash.slice(1));
  if (!params.get('o')) return;
  const next = decode(params.get('o'));
  closed = false; outcome = '';
  let account;
  try { account = await server.loadAccount(next.escrow); }
  catch (e) { if (e?.response?.status !== 404) throw e; closed = true; }
  if (account && !core.verify(next, account)) throw new Error('This order link does not match what is on Stellar. Do not trust it.');
  if (closed) outcome = await readOutcome(next);
  order = next;
  txs = { Release: core.ending(order, 'Release'), Refund: core.ending(order, 'Refund') };
  const kind = params.get('k');
  if (kind === 'Release' || kind === 'Refund') txs[kind] = core.readSigned(order, kind, params.get('x'));
  role = ROLES.find(r => keys[order.keys[r]]) || null;
  remember(); show('order'); await timeline();
}

async function submit(tx, message, kind) {
  const result = await server.submitTransaction(tx);
  closed = true; outcome = kind;
  log(message, result.hash);
  remember(); await timeline();
}

async function approve(kind) {
  const tx = txs[kind];
  tx.sign(pairFor(order.keys[role]));
  const signers = core.signedBy(order, tx);
  if (signers.length < 2) { log(role + ' approved. One more person is needed.'); return; }
  await submit(tx, kind === 'Release' ? 'Seller paid.' : 'Buyer refunded.', kind);
}

async function steal() {
  const me = order.keys[role];
  const tx = new S.TransactionBuilder(await server.loadAccount(order.escrow), { fee: '1000', networkPassphrase: S.Networks.TESTNET })
    .addOperation(S.Operation.payment({ destination: order.keys.Seller, asset: S.Asset.native(), amount: String(order.amount) }))
    .setTimeout(60).build();
  tx.sign(pairFor(me));
  await server.submitTransaction(tx);
}

const shareLink = (kind) => location.origin + location.pathname + '#' +
  new URLSearchParams(kind ? { o: encode(order), k: kind, x: txs[kind].toXDR() } : { o: encode(order) });

async function share(link) {
  if (navigator.share) await navigator.share({ title: 'HoldAm order', url: link });
  else window.open('https://wa.me/?text=' + encodeURIComponent(link), '_blank', 'noopener');
}

function button(text, onclick, props = {}) {
  return el('button', text, { onclick, disabled: busy || closed, ...props });
}

function render() {
  document.querySelectorAll('.setup').forEach(n => { n.hidden = !!order; });
  $('create').disabled = $('getCode').disabled = busy;
  $('order').hidden = !order;
  document.body.classList.toggle('busy', busy);
  if (!order) return;

  $('summary').textContent = `${order.item}: ₦${order.naira.toLocaleString()} (${order.amount} test XLM)`;
  $('deadline').textContent = closed ? 'Check the Stellar link below for the record.' :
    'Automatic refund available after ' + new Date(order.deadline * 1000).toLocaleString();
  $('escrowLink').href = EXPLORER + 'account/' + order.escrow;

  const mine = ROLES.filter(r => keys[order.keys[r]]);
  $('tabs').replaceChildren(...(mine.length > 1 ? mine.map(r =>
    button(r, () => { role = r; render(); }, { className: r === role ? '' : 'alt', disabled: false })) : []));
  $('who').textContent = role ? 'You are the ' + role + '.' : 'This phone has no key for this order. You can only watch.';

  const done = { Release: 'Closed: seller paid', Refund: 'Closed: buyer refunded' };
  const approvals = ['Release', 'Refund'].map(k => core.signedBy(order, txs[k]));
  $('status').textContent = closed ? done[outcome] || 'Closed' :
    approvals.some(a => a.length) ? 'Locked, waiting for a second approval' : 'Money locked';
  const signed = outcome ? core.signedBy(order, txs[outcome]) : approvals.flat();
  $('seals').replaceChildren(...ROLES.map(r => el('li', r, { className: signed.includes(r) ? 'on' : '' })));

  $('result').hidden = !closed;
  $('result').textContent = closed ? '✓ ' + (DONE[outcome] || 'Order closed') : '';
  $('parties').replaceChildren(...ROLES.flatMap(r => [el('dt', r + (keys[order.keys[r]] ? ' (on this phone)' : '')), el('dd', short(order.keys[r]))]));
  $('guide').textContent = closed ? '' : {
    Buyer: 'Got your item and it’s right? Approve paying the seller. Problem? Approve a refund and ask the referee.',
    Seller: 'Deliver the item, then approve payment. Buyer silent? Ask the referee before the deadline.',
    Referee: 'Hear both sides, then approve the fair outcome. Your approval plus one other decides it.'
  }[role] || '';

  const actions = [];
  for (const kind of ['Release', 'Refund']) {
    const signers = core.signedBy(order, txs[kind]);
    const label = kind === 'Release' ? 'pay the seller' : 'refund the buyer';
    if (signers.length) actions.push(el('p', signers.join(' and ') + ' approved: ' + label));
    if (signers.length >= 2 && !closed) actions.push(button('Send again: ' + label, () => run(() => submit(txs[kind], 'Sent.', kind))));
    if (role && !signers.includes(role)) actions.push(button('Approve: ' + label, () => run(() => approve(kind))));
    if (signers.length === 1 && mine.length === 1) actions.push(button('Send my approval', () => run(() => share(shareLink(kind))), { className: 'alt' }));
  }
  if (role) actions.push(button('Try to take the money alone', () => run(steal), { className: 'danger' }));
  actions.push(button('Refund after deadline', () => run(() => submit(core.timeoutRefund(order), 'Deadline passed. Buyer refunded.', 'Refund')), { className: 'alt' }));
  actions.push(button('Share this order', () => run(() => share(shareLink())), { className: 'alt', disabled: busy }));
  $('actions').replaceChildren(...actions);
}

async function run(task) {
  busy = true; render();
  try { await task(); } catch (e) { log(explain(e)); }
  busy = false; render();
}

if (window.StellarSdk) {
  S = window.StellarSdk;
  server = new S.Horizon.Server('https://horizon-testnet.stellar.org');
  core = HoldAm.create(S);
  keys = store.get('holdam-keys') || {};
  $('create').onclick = () => run(createOrder);
  $('getCode').onclick = () => run(myCode);
  $('new').onclick = () => { location.href = location.pathname; };
  window.addEventListener('hashchange', () => { if (!busy) run(openOrder); });
  document.querySelectorAll('[data-go]').forEach(n => { n.onclick = () => show(n.dataset.go); });
  $('join').onclick = () => {
    const link = $('joinLink').value.trim(), at = link.indexOf('#o=');
    if (at < 0) log('That is not a HoldAm order link.'); else location.hash = link.slice(at + 1);
  };
  document.querySelectorAll('[data-demo]').forEach(n => { n.onclick = () => {
    const v = n.dataset.demo, flow = $('flow');
    flow.dataset.at = v;
    $('demoText').textContent = { 0: 'Buyer’s money is now locked.', 50: 'Two approved: the seller is paid.', '-1': 'Two approved: the buyer gets it back.' }[v];
  }; });
  show('home');
  run(openOrder);
} else {
  log('Could not load the Stellar library. Check your connection and reload.');
}
