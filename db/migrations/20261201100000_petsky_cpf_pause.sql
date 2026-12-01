-- PetskySign: wrong CPFs pause the check instead of locking it for good.
-- After 5 in a row the check waits 30 minutes; after 15 in 24 hours it
-- stops until the sender sends the link again or corrects the signer (the
-- copy: until the business sends it). The count runs from the first wrong
-- CPF of the day (*_attempts_since). Same for the CPF before signing
-- (identity_*) and the one the signed copy asks for (copy_unlock_*).
--
-- Signers locked by the old rule (5 wrong CPFs, for good) start a new day
-- at their next try.

alter table public.signers
  add column if not exists identity_attempts_since bigint,
  add column if not exists identity_paused_until bigint,
  add column if not exists copy_unlock_attempts_since bigint,
  add column if not exists copy_unlock_paused_until bigint;
