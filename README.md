# HoldAm

Pay online vendors without "what I ordered vs what I got".

The buyer locks the price in a Stellar account that no single person can move. Any 2 of 3 (buyer, seller, referee) release or refund it. If nobody acts, it can be returned after a deadline.

**For:** people buying from small online vendors who don't want to pay upfront on trust alone.

## What's in it
- **Native multi-signature escrow**, no smart contract.
- **Deadline refund** using a pre-authorised transaction with a minimum time.
- **Separate devices:** each person holds their own key and passes approvals by link.
- **Tamper checks:** every order detail is hashed into the transaction memo and checked against the account on chain.
- **One-phone demo** and a "try to take the money alone" button.

## Run it
Serve the folder (GitHub Pages, or `python3 -m http.server`) and open `index.html`.

Tests: `node --test`. They use a stand-in SDK, so they check HoldAm's logic, not Stellar itself.

## Limits
- Testnet only, with a fixed demo naira rate.
- Test keys are kept in browser storage, which is not safe for real money.
- The chain cannot see deliveries. The referee must be trusted.
- After delivery, a seller facing a silent buyer needs the referee before the deadline. After it, anyone can trigger the refund.
- Any two of the three can act together against the third.

## Testnet proof
- Lock: `0928581e7c0f22216b1f25547ec2e4d05154aa825a7dc44d5782aea038f98456`
- Pay seller: `be31470370c8c8f1bcebe04d5d1859ae3b2a77f11a3b3739b269cfe790acddd0`
- Deadline refund: `27c0c4dcebe4809c169225e20a445bbc697cb332e139d79abca7995a71571ed8`

## Try it
- App: https://0xabdulbasit.github.io/holdam-app/
- Judge demo: https://0xabdulbasit.github.io/holdam-app/demo.html
