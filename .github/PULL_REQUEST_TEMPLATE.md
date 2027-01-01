## What problem does this solve?

<!-- Link the issue if there is one, and describe the problem in a sentence or two. -->

## What changed?

<!-- Summarize the change. Call out anything user-visible, protocol-visible, or
     packaging-related, and note if Host/Client/Android behavior differs. -->

## How was it tested?

<!-- List the checks you actually ran, for example:
     npm run typecheck, npm run test:unit, npm run build:client,
     cargo test --manifest-path src-tauri/Cargo.toml --features host-edition,
     Android JVM tests. Say plainly what you did not test. -->

## Checklist

- [ ] The change is focused and does not include unrelated edits.
- [ ] No credentials, tokens, private keys, certificates, keystores, `.env` files,
      databases, logs, local paths, personal domains/IPs, or other personal data.
- [ ] No hidden/default server endpoint was added; any prefill stays an editable
      suggestion that is never contacted automatically.
- [ ] Host-only code stays compiled out of the Client build, and TLS stays mandatory
      for non-loopback servers (no certificate bypass or plaintext fallback).
- [ ] Documentation under `docs/` is updated if behavior, packaging, permissions,
      or network requirements changed.
- [ ] Tests were added or updated for behavior changes, and lockfiles are in sync
      with any manifest changes.
