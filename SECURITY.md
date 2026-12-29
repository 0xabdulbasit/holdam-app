# Security notes (testnet prototype, not audited)

- **Keys:** secret keys are stored unencrypted in `localStorage`. Any script on the page's origin (including other GitHub Pages sites of the same user) or anyone with the unlocked phone can read them. Clearing browser data loses them, including access to refunded test money.
- **Wallet signing is not implemented.** Extension wallets do not run in Android Chrome, and another signer would need a new key and approval flow. It is required before real money.
- **Approvals:** for a closed order HoldAm checks the recorded signatures against the three public keys. This shows which keys signed, not who used them or when each signed. A deadline refund carries no signatures.
- **No** script integrity check or content security policy.

## Tests
- `node --test` (logic, stand-in SDK)
- `python3 browser-tests/qa.py` (needs Playwright; stand-in network)
- `node scripts/testnet.js` (real testnet)
