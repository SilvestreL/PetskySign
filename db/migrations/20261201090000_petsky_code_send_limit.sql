-- PetskySign: how many one-time codes went to a signer in the current 24 h
-- window, by WhatsApp or email, before signing or for the signed copy. Each
-- code is a message on the tutor's phone, sent from the business's number;
-- a new code a minute alone would let anyone holding the link send them
-- without end (signer-checks.ts, CODE_SEND_LIMIT).

alter table public.signers
  add column if not exists codes_sent integer not null default 0
    check (codes_sent >= 0),
  add column if not exists codes_sent_since bigint;
