// Run with: node --test
// Uses a small stand-in for the SDK: checks our logic, not Stellar's behaviour.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { create, encode, decode, ROLES } = require('../core.js');

const hash = data => crypto.createHash('sha256').update(data).digest();
class Builder {
  constructor(account, options) { this.body = { ...account, ...options, ops: [] }; }
  addOperation(op) { this.body.ops.push(op); return this; }
  build() { const body = this.body; return { body, hash: () => hash(JSON.stringify(body)) }; }
  static fromXDR(text) { return { hash: () => Buffer.from(text, 'hex') }; }
}
const op = type => args => ({ type, ...args });
const S = {
  hash,
  Memo: { hash: h => h.toString('hex') },
  Account: class { constructor(id, sequence) { this.id = id; this.sequence = sequence; } },
  TransactionBuilder: Builder,
  Networks: { TESTNET: 'test' },
  Asset: { native: () => 'XLM' },
  Operation: { setOptions: op('setOptions'), payment: op('payment'), accountMerge: op('accountMerge') },
  StrKey: { encodePreAuthTx: h => 'T' + h.toString('hex') }
};
const core = create(S);
const order = {
  item: 'Shoes ₦', naira: 25000, amount: 50, deadline: 1000, escrow: 'E', sequence: '7',
  keys: { Buyer: 'B', Seller: 'S', Referee: 'R' }
};
const account = () => ({
  signers: [...ROLES.map(r => ({ key: order.keys[r], weight: 1 })),
    { key: 'E', weight: 0 },
    { key: S.StrKey.encodePreAuthTx(core.timeoutRefund(order).hash()), weight: 2 }],
  thresholds: { low_threshold: 2, med_threshold: 2, high_threshold: 2 },
  sequence: '7', subentry_count: 4,
  balances: [{ asset_type: 'native', balance: '54' }]
});

test('order links survive encoding, including ₦', () => assert.deepStrictEqual(decode(encode(order)), order));
test('only Release pays the seller', () => {
  const pays = kind => core.ending(order, kind).body.ops.some(o => o.type === 'payment');
  assert.ok(pays('Release'));
  assert.ok(!pays('Refund'));
});
test('timeout refund waits for the deadline and returns to the buyer', () => {
  const { body } = core.timeoutRefund(order);
  assert.strictEqual(body.timebounds.minTime, 1000);
  assert.strictEqual(body.ops.at(-1).destination, 'B');
});
test('a genuine order verifies', () => assert.ok(core.verify(order, account())));
test('edited links are refused', () => {
  const swapped = { ...order, keys: { Buyer: 'B', Seller: 'R', Referee: 'S' } };
  for (const bad of [{ ...order, item: 'Other' }, { ...order, naira: 1 }, swapped]) {
    assert.ok(!core.verify(bad, account()));
  }
});
test('a half-signed transaction must match the order', () => {
  const good = core.ending(order, 'Release').hash().toString('hex');
  assert.ok(core.readSigned(order, 'Release', good));
  assert.throws(() => core.readSigned(order, 'Refund', good), /altered/);
});
test('hidden signers, extra entries and a wrong sequence are refused', () => {
  const a = account();
  a.signers.push({ key: 'ATTACKER', weight: 2 });
  assert.ok(!core.verify(order, a));
  assert.ok(!core.verify(order, { ...account(), subentry_count: 5 }));
  assert.ok(!core.verify(order, { ...account(), sequence: '8' }));
});
test('a shown price that differs from the locked amount is refused', () =>
  assert.ok(!core.verify({ ...order, amount: 1 }, account())));
test('signers come from recorded signatures only', () => {
  const hash = core.ending(order, 'Release').hash().toString('hex');
  const K = { fromPublicKey: id => ({ verify: (h, sig) => sig.toString() === id }) };
  const found = create({ ...S, Keypair: K }).closing(order, [{ hash, signatures: ['B', 'S'].map(k => Buffer.from(k).toString('base64')) }]);
  assert.deepStrictEqual(found.by, ['Buyer', 'Seller']);
  assert.strictEqual(core.closing(order, [{ hash: 'other' }]), null);
});
test('interrupted funding is returned, kept or waited on correctly', () => {
  const signer = weight => ({ signers: [{ key: 'E', weight }] });
  assert.strictEqual(core.recovery(signer(1), 'E', 0), 'return');
  assert.strictEqual(core.recovery(signer(0), 'E', 0), 'locked');
  assert.strictEqual(core.recovery(null, 'E', 10), 'wait');
  assert.strictEqual(core.recovery(null, 'E', 999), 'drop');
});
test('closing works when the SDK returns plain Uint8Array hashes', () => {
  const plain = data => new Uint8Array(hash(data));
  class B2 extends Builder { build() { const t = super.build(); return { ...t, hash: () => plain(JSON.stringify(t.body)) }; } }
  const K = { fromPublicKey: id => ({ verify: (h, sig) => Buffer.from(sig).toString() === id }) };
  const c = create({ ...S, hash: plain, Memo: { hash: h => Buffer.from(h).toString('hex') }, StrKey: { encodePreAuthTx: h => 'T' + Buffer.from(h).toString('hex') }, TransactionBuilder: B2, Keypair: K });
  const id = Buffer.from(c.ending(order, 'Release').hash()).toString('hex');
  assert.deepStrictEqual(c.closing(order, [{ hash: id, signatures: [Buffer.from('B').toString('base64')] }]).by, ['Buyer']);
});
