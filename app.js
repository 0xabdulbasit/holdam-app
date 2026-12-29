/* global StellarSdk, HoldAm */
const { ROLES, RESERVE, encode, decode } = HoldAm;
const EXPLORER = 'https://stellar.expert/explorer/testnet/';
const NAIRA_PER_XLM = 500; // fixed demo rate, not a market price
const $ = id => document.getElementById(id);
let S, server, core;
let keys = {};   // secrets held by THIS device, by public key
let order = null, txs = {}, role = null, busy = false, closed = false, outcome = '', evidence = null;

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
  if (all.some(c => c.endsWith('bad_auth'))) return 'Blocked: one person cannot move the money. It is still locked.';
  if (all.includes('tx_too_early')) return 'Not yet: the deadline has not passed, so the money is still locked.';
  if (all.includes('tx_bad_seq')) return 'This order has already moved. Reopen it to see the result.';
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
  store.set('holdam-pending', [...(store.get('holdam-pending') || []), { escrow: escrow.publicKey(), buyer: people.Buyer, at: Date.now() }]);
  await send(open);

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
  let result;
  store.set('holdam-orders', [{ o: encode(draft), item, naira, escrow: draft.escrow, status: 'Unconfirmed' }, ...(store.get('holdam-orders') || [])]);
  try { result = await send(tx); }
  catch (error) { await recover(); throw error; }
  store.set('holdam-pending', (store.get('holdam-pending') || []).filter(x => x.escrow !== source));
  delete keys[source]; store.set('holdam-keys', keys); // it has no power now

  log('Locked. No single person can move the money.', result.hash);
  location.hash = 'o=' + encode(draft);
  await openOrder();
}

// Only a closing transaction identical to one we build from this link counts.
async function readOutcome(o) {
  const { records } = await server.transactions().forAccount(o.escrow).order('desc').limit(10).call();
  const found = core.closing(o, records);
  if (!found) throw new Error('This closed order cannot be verified against Stellar. Do not trust the link.');
  return found;
}
const dropOrder = escrow => store.set('holdam-orders', (store.get('holdam-orders') || []).filter(x => x.escrow !== escrow));
// Return test money from any funding that was interrupted before the lock.
async function recover() {
  for (const p of store.get('holdam-pending') || []) {
    try {
      let account = null;
      try { account = await server.loadAccount(p.escrow); } catch (e) { if (e?.response?.status !== 404) throw e; }
      const next = core.recovery(account, p.escrow, (Date.now() - p.at) / 1000);
      if (next === 'wait') continue;
      if (next === 'return') {
        const undo = new S.TransactionBuilder(account, { fee: '1000', networkPassphrase: S.Networks.TESTNET })
          .addOperation(S.Operation.accountMerge({ destination: p.buyer })).setTimeout(60).build();
        undo.sign(pairFor(p.escrow));
        await send(undo);
        log('An unfinished order was not locked. Its test money went back to the buyer key.');
      }
      if (next !== 'locked') dropOrder(p.escrow);
      store.set('holdam-pending', store.get('holdam-pending').filter(x => x.escrow !== p.escrow));
    } catch { log('An unfinished order could not be checked. It will be retried when you reopen HoldAm.'); }
  }
}
// A lost connection does not mean failure: ask Stellar before saying so.
async function send(tx) {
  try { return await server.submitTransaction(tx); }
  catch (error) {
    const hash = tx.hash().toString('hex');
    try { if ((await server.transactions().transaction(hash).call()).successful) return { hash }; } catch { /* not found */ }
    throw error;
  }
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
  const all = saved(), open = all.filter(x => ['Active', 'Unconfirmed'].includes(x.status)).length;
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

let picked = '';
const caseKey = () => 'holdam-case-' + order.escrow;
const statement = (who, why) => S.hash(JSON.stringify(['holdam-dispute', order.escrow, who, why]));
// A statement counts only if the named participant's key signed it for this order.
function readCase(c) {
  try {
    const sig = S.hash('x').constructor.from(c.sig, 'hex');
    return S.Keypair.fromPublicKey(order.keys[c.role]).verify(statement(c.role, c.why), sig) ? c : null;
  } catch { return null; }
}
async function raise() {
  const why = $('why').value.trim();
  if (!why) throw new Error('Say what went wrong first.');
  store.set(caseKey(), { role, why, sig: pairFor(order.keys[role]).sign(statement(role, why)).toString('hex') });
  render();
  await share(shareLink());
}
async function check() {
  if (closed) { log('This escrow is closed. Use the timeline receipts.'); return; }
  const ok = core.verify(order, await server.loadAccount(order.escrow));
  log(ok ? 'Checked on Stellar: each person has 1 signing weight, 2 are needed, and the escrow has no key of its own.' : 'WARNING: the lock does not match this order. Do not trust it.');
}
function tick() {
  if (!order) return;
  const left = order.deadline - Math.floor(Date.now() / 1000);
  const d = Math.floor(left / 86400), h = Math.floor(left % 86400 / 3600), m = Math.floor(left % 3600 / 60);
  const soon = left < 3600;
  $('deadline').className = !closed && soon ? 'warn' : '';
  $('deadline').textContent = closed ? 'Order closed. No deadline applies.' :
    left > 0 ? `${soon ? 'Deadline close: ' : 'Refund opens in '}${d}d ${h}h ${m}m ${left % 60}s. After that, anyone can send the buyer’s refund.` :
    'Deadline passed. The refund is not automatic: someone must tap Refund after deadline. Until then, two people can still pay the seller.';
}
function trust() {
  const signed = { Release: core.signedBy(order, txs.Release), Refund: core.signedBy(order, txs.Refund) };
  const kind = (closed && outcome) || picked || (signed.Refund.length > signed.Release.length ? 'Refund' : 'Release');
  const who = closed ? evidence?.by || [] : signed[kind], goal = kind === 'Release' ? 'pay the seller' : 'refund the buyer';
  ROLES.forEach((r, i) => ['n', 'l'].forEach(p => $(p + i).classList.toggle('on', who.includes(r))));
  $('count').textContent = closed ? '✓' : Math.min(who.length, 2) + '/2';
  ['Release', 'Refund'].forEach(k => $('see' + k).setAttribute('aria-pressed', k === kind));
  $('need').textContent = closed ? (DONE[outcome] || 'Closed') + '. ' + (!evidence ? 'Signers not read from Stellar yet.' :
    evidence.timeout ? 'Sent after the deadline with no signatures. Nobody approved it then; it was pre-set when the money was locked.' :
    'Stellar recorded signatures from the ' + evidence.by.join(' and ') + ' keys. This shows which keys signed, not who held the phone.') :
    who.length >= 2 ? 'Threshold reached to ' + goal + '. Waiting for Stellar.' :
    who.length ? `On this phone or link: ${who[0]} signed to ${goal}. One of ${ROLES.filter(r => r !== who[0]).join(' or ')} must also approve.` :
    'No approvals yet. Any two can ' + goal + '.';
  $('parties').replaceChildren(...ROLES.map(r => {
    const key = order.keys[r], seen = saved().filter(x => { try { return decode(x.o).keys[r] === key; } catch { return false; } }).length;
    const said = closed ? (who.includes(r) ? 'signature recorded on Stellar' : 'no signature on the closing transaction') : ['Release', 'Refund'].filter(k => signed[k].includes(r)).map(k => k === 'Release' ? 'approved paying seller' : 'approved refund').join(', ');
    const row = el('p', `${r}${keys[key] ? ' (this phone)' : ''}: ${said || 'no approval seen here'}. In ${seen} order(s) saved on this phone. `);
    row.append(el('a', short(key), { href: EXPLORER + 'account/' + key, target: '_blank', rel: 'noopener' }));
    return row;
  }));
  const c = readCase(store.get(caseKey()));
  $('case').replaceChildren(el('p', c ? `${c.role} raised: “${c.why}” (signature verified)` : 'No dispute on this phone.'),
    el('p', closed ? 'The order is closed, so no action remains.' : c ? 'Next: the referee hears both sides. Money moves only with two approvals, or by the deadline refund. A statement alone moves nothing.' : 'This is only a signed note shared by link. Nobody is notified unless you send it, and HoldAm does not decide disputes. It is not stored on Stellar and does not freeze the money or stop the deadline.'));
  $('why').disabled = $('raise').disabled = busy || closed || !role;
  $('proof').textContent = `Status: ${closed ? DONE[outcome] || 'Closed' : 'Locked'}. Escrow account (not a smart contract): ${order.escrow}`;
  tick();
}

async function openOrder() {
  const params = new URLSearchParams(location.hash.slice(1));
  if (!params.get('o')) return;
  const next = decode(params.get('o'));
  closed = false; outcome = ''; evidence = null;
  let account;
  try { account = await server.loadAccount(next.escrow); }
  catch (e) { if (e?.response?.status !== 404) throw e; closed = true; }
  if (account && !core.verify(next, account)) throw new Error('This order link does not match what is on Stellar. Do not trust it.');
  if (closed) { evidence = await readOutcome(next); outcome = evidence.kind; }
  order = next;
  txs = { Release: core.ending(order, 'Release'), Refund: core.ending(order, 'Refund') };
  const kind = params.get('k');
  if (kind === 'Release' || kind === 'Refund') txs[kind] = core.readSigned(order, kind, params.get('x'));
  role = ROLES.find(r => keys[order.keys[r]]) || null;
  const c = params.get('d');
  if (c) { let got = null; try { got = readCase(decode(c)); } catch { /* bad link */ }
    if (got) store.set(caseKey(), got); else log('A dispute statement in this link failed verification and was ignored.'); }
  picked = '';
  remember(); show('order'); await timeline();
}

async function submit(tx, message, kind) {
  const result = await send(tx);
  closed = true; outcome = kind; evidence = null;
  try { evidence = await readOutcome(order); } catch { log('Sent. Reopen the order to read who signed from Stellar.'); }
  log(message, result.hash);
  remember(); await timeline();
}

async function approve(kind) {
  const tx = txs[kind];
  if (core.signedBy(order, tx).includes(role)) return;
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
  new URLSearchParams({ o: encode(order), ...(kind && { k: kind, x: txs[kind].toXDR() }), ...(store.get(caseKey()) && { d: encode(store.get(caseKey())) }) });

const whatsapp = text => window.open('https://wa.me/?text=' + encodeURIComponent(text), '_blank', 'noopener');
async function copy(text) { await navigator.clipboard.writeText(text); log('Copied. Paste it into your chat.'); }
const details = () => `HoldAm practice order: ${order.item}, ₦${order.naira.toLocaleString('en-NG')}. Deadline: ${new Date(order.deadline * 1000).toLocaleString('en-NG')}. Open in Chrome to check it: ${shareLink()}`;
const invite = who => whatsapp(`Please be the ${who} for my HoldAm practice order. Open ${location.origin + location.pathname} in Chrome, tap Wallet, then “Get my code”, and send me the code.`);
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

  $('summary').textContent = `${order.item}: ₦${order.naira.toLocaleString('en-NG')} (${order.amount} test coins)`;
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

  $('paid').hidden = closed;
  $('paid').textContent = `✓ Checked on Stellar when opened: ₦${order.naira.toLocaleString('en-NG')} (practice money) is locked. Don’t rely on screenshots. Open the link yourself and check the address is ${location.host}.`;
  trust();
  const actions = [];
  for (const kind of ['Release', 'Refund']) {
    const signers = core.signedBy(order, txs[kind]);
    const label = kind === 'Release' ? 'pay the seller' : 'refund the buyer';
    const action = kind === 'Release' ? 'Approve payment release' : role === 'Buyer' ? 'Request your money back' : 'Approve money back to buyer';
    if (signers.length) actions.push(el('p', signers.join(' and ') + ' approved: ' + label));
    if (signers.length >= 2 && !closed) actions.push(button('Send again: ' + label, () => run(() => submit(txs[kind], 'Sent.', kind))));
    if (role && !signers.includes(role)) actions.push(button(action, () => run(() => approve(kind))));
    if (signers.length === 1 && mine.length === 1) actions.push(button('Send my approval', () => run(() => share(shareLink(kind))), { className: 'alt' }));
  }
  if (role) actions.push(button('Test: try to move it alone', () => run(steal), { className: 'danger' }));
  actions.push(button('Deadline passed? Get money back', () => run(() => submit(core.timeoutRefund(order), 'Deadline passed. Buyer refunded.', 'Refund')), { className: 'alt' }));
  actions.push(button('Send on WhatsApp', () => whatsapp(details()), { className: 'alt', disabled: false }));
  actions.push(button('Copy details (for Instagram DM)', () => run(() => copy(details())), { className: 'alt', disabled: false }));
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
  ['Release', 'Refund'].forEach(k => { $('see' + k).onclick = () => { picked = k; render(); }; });
  $('raise').onclick = () => run(raise);
  $('check').onclick = () => run(check);
  $('copy').onclick = () => run(async () => {
    await navigator.clipboard.writeText([$('proof').textContent, ...[...document.querySelectorAll('#timeline a')].map(a => a.href)].join('\n'));
    log('Proof copied.');
  });
  setInterval(tick, 1000);
  $('askSeller').onclick = () => invite('seller');
  $('askReferee').onclick = () => invite('referee');
  const online = () => { $('offline').hidden = navigator.onLine; };
  addEventListener('online', online); addEventListener('offline', online); online();
  show('home');
  run(async () => { await recover(); await openOrder(); });
} else {
  document.querySelectorAll('[data-view]').forEach(n => { n.hidden = n.dataset.view !== 'home'; });
  document.querySelectorAll('button').forEach(n => { n.disabled = true; });
  log('Could not load the Stellar library. Check your connection and reload.');
}
