# Architecture

    User
     ↓
    HoldAm page (static, no backend)
     ↓
    Signatures from 2 of 3 keys held in participants' browsers
     ↓
    Stellar testnet (Horizon)
     ↓
    Escrow account: pays the seller or merges back to the buyer
     ↓
    Transaction hash anyone can check

It uses native Stellar accounts, multisignature and a pre-authorised, time-bounded refund. There is no Soroban contract.

**Lock.** The buyer creates the escrow account, then one transaction adds three signers (weight 1), the refund hash (weight 2), sets every threshold to 2 and disables the escrow's own key.

**What Stellar enforces.** Two signatures to move money, the refund's earliest time, and one use per sequence number.

**What the page checks.** Exactly those signers, no extra entries, the sequence, price against amount, and that a closing transaction matches the order.

## Limits
- Not audited. Testnet only.
- Private keys live in browser storage. Script injected into the page could steal them. A wallet would be needed for real money.
- In the one-phone demo one device holds all three keys, so it shows the mechanics, not separation of power.
- Any two people can act against the third. After the deadline, release and refund can race.
- A deadline refund must be sent by someone. The chain cannot see delivery.
- The Stellar library loads from a CDN without an integrity hash.
- Dispute statements are off-chain.

`node --test` checks app logic with a stand-in SDK. `node scripts/testnet.js` checks the rules on real testnet.
