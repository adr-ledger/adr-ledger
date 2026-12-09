# @adr-ledger/core

Core primitives of the **ADR Ledger** record format v0.1, shared by the SDK, the MCP interceptor, the verifier and the
service: JSON canonicalization (JCS + NFC), salted record hashes, per-record secrets, RFC 6962 Merkle trees and proofs,
Ed25519 signing, record schemas, escrow envelopes (HPKE) and reconciliation tags.

> **Technical preview (0.1.0-preview).** Most applications should depend on
> [`@adr-ledger/sdk`](https://www.npmjs.com/package/@adr-ledger/sdk) instead; this package is installed with it.
> 技術預覽版；開發者文件見官網 `/docs/`。

```bash
npm install @adr-ledger/core@preview
```

```ts
import { canonicalize, sha256Hex } from '@adr-ledger/core';   // ESM
const core = require('@adr-ledger/core');                      // CommonJS
```

Node.js ≥ 22.13. Pure JavaScript (`@noble/hashes`, `@noble/curves`); no native modules. Existing exports never change
meaning within 0.x; new ones may be added.

## License

Apache-2.0 (see LICENSE).
