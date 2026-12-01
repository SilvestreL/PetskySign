-- PetskySign: the signing link stays the same until it ends. Besides the
-- hash that finds the signer (signing_token_hash), the token is kept
-- encrypted (AES-256-GCM, petsky/stable-signing-link.ts) with a key from the
-- environment, so copying the link or reminding gives out the link the
-- signer already holds instead of a new one that kills it.
--
-- Rows sent before this have no copy: the first time their link is asked
-- for, a new one is made once and kept, and from then on it stays.

alter table public.signers
  add column if not exists signing_token_encrypted text;
