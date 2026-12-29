// Escrow logic only, no UI. `S` is the Stellar SDK, passed in so it can be tested.
(function (root) {
  const ROLES = ['Buyer', 'Seller', 'Referee'];
  const RESERVE = 4; // XLM for account reserves (3) and fees; goes back to the buyer

  const encode = obj => btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(obj))))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const decode = text => JSON.parse(new TextDecoder().decode(
    Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))));

  function create(S) {
    // Every order detail goes into the memo, so every signature commits to it.
    const memo = o => S.Memo.hash(S.hash(JSON.stringify(
      [o.item, o.naira, o.amount, o.deadline, o.escrow, o.keys.Buyer, o.keys.Seller, o.keys.Referee])));

    const builder = (source, sequence, options) => new S.TransactionBuilder(
      new S.Account(source, sequence),
      { fee: '1000', networkPassphrase: S.Networks.TESTNET, ...options });

    const removeSigner = signer => S.Operation.setOptions({ signer: { ...signer, weight: 0 } });
    const removePeople = (tb, o) => ROLES.forEach(r => tb.addOperation(removeSigner({ ed25519PublicKey: o.keys[r] })));
    const close = (tb, o) => tb.addOperation(S.Operation.accountMerge({ destination: o.keys.Buyer }));

    // Pre-authorised at creation: anyone may send it after the deadline, nobody before.
    function timeoutRefund(o) {
      const tb = builder(o.escrow, o.sequence, { memo: memo(o), timebounds: { minTime: o.deadline, maxTime: 0 } });
      removePeople(tb, o); // the network removes the pre-auth signer itself
      close(tb, o);
      return tb.build();
    }

    // kind is 'Release' (pay seller) or 'Refund' (back to buyer). Needs 2 signatures.
    function ending(o, kind) {
      const tb = builder(o.escrow, o.sequence, { memo: memo(o), timebounds: { minTime: 0, maxTime: 0 } });
      if (kind === 'Release') {
        tb.addOperation(S.Operation.payment({ destination: o.keys.Seller, asset: S.Asset.native(), amount: String(o.amount) }));
      }
      removePeople(tb, o);
      tb.addOperation(removeSigner({ preAuthTx: timeoutRefund(o).hash() }));
      close(tb, o);
      return tb.build();
    }

    // Is the on-chain account really the order described in the link?
    function verify(o, account) {
      const weight = key => (account.signers.find(s => s.key === key) || {}).weight || 0;
      const t = account.thresholds;
      const balance = Number(account.balances.find(b => b.asset_type === 'native').balance);
      // No hidden signers or extra entries, and the closing transactions must still be usable.
      return Number.isInteger(o.amount) && o.amount >= 1 && o.naira === o.amount * 500 &&
        account.signers.filter(s => s.weight > 0).length === 4 &&
        account.subentry_count === 4 && !account.num_sponsoring &&
        account.sequence === o.sequence &&
        new Set(ROLES.map(r => o.keys[r])).size === 3 &&
        ROLES.every(r => weight(o.keys[r]) === 1) &&
        weight(o.escrow) === 0 &&
        weight(S.StrKey.encodePreAuthTx(timeoutRefund(o).hash())) === 2 &&
        [t.low_threshold, t.med_threshold, t.high_threshold].every(v => v === 2) &&
        balance >= o.amount + RESERVE - 1;
    }

    // Accept a half-signed transaction only if it matches what we build ourselves.
    function readSigned(o, kind, xdr) {
      const expected = ending(o, kind);
      const tx = S.TransactionBuilder.fromXDR(xdr, S.Networks.TESTNET);
      if (hex(tx.hash()) !== hex(expected.hash())) {
        throw new Error('This link was altered. Do not sign it.');
      }
      const signatures = tx.signatures || [];
      if (signatures.length && signatures.length !== signedBy(o, tx).length) {
        throw new Error('This link carries an unknown or duplicate signature.');
      }
      return tx;
    }

    const signedBy = (o, tx) => ROLES.filter(r => {
      const key = S.Keypair.fromPublicKey(o.keys[r]);
      return tx.signatures.some(s => key.verify(tx.hash(), s.signature()));
    });

    // Newer SDKs return a plain Uint8Array, whose toString('hex') is not hex.
    const hex = b => b.constructor === Uint8Array ? Array.from(b, x => x.toString(16).padStart(2, '0')).join('') : b.toString('hex');
    const fromBase64 = (s, like) => like.constructor === Uint8Array ? Uint8Array.from(atob(s), c => c.charCodeAt(0)) : like.constructor.from(s, 'base64');

    // Read who authorised a closed order from what Stellar recorded, never from page state.
    function closing(o, records) {
      const built = [['Release', ending(o, 'Release')], ['Refund', ending(o, 'Refund')], ['Refund', timeoutRefund(o), true]];
      for (const record of records) {
        const found = built.find(([, tx]) => hex(tx.hash()) === record.hash);
        if (!found || record.successful === false) continue;
        const [kind, tx, timeout = false] = found;
        const bytes = (record.signatures || []).map(s => fromBase64(s, tx.hash()));
        const by = ROLES.filter(r => bytes.some(b => S.Keypair.fromPublicKey(o.keys[r]).verify(tx.hash(), b)));
        return { kind, timeout, by };
      }
      return null;
    }

    // What to do with an order whose funding may have been interrupted.
    function recovery(account, escrow, age) {
      if (!account) return age > 180 ? 'drop' : 'wait';
      const own = account.signers.find(s => s.key === escrow);
      return own && own.weight > 0 ? 'return' : 'locked';
    }

    return { closing, recovery, timeoutRefund, ending, verify, readSigned, signedBy };
  }

  const api = { ROLES, RESERVE, encode, decode, create };
  if (typeof module !== 'undefined') module.exports = api; else root.HoldAm = api;
})(this);
