"use client";

import {
  ClipboardPasteIcon,
  FileTextIcon,
  LockIcon,
  ShieldCheckIcon,
} from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from "react";

import { useBranding } from "@/components/layout/branding-provider";
import { PublicLegalFooter } from "@/components/layout/public-legal-links";
import { FieldShell, ShellButton } from "@/components/shared/form-shell";
import { tr } from "@/lib/petsky/locale";
import type { SigningVerificationState } from "@/lib/schemas/signing";

type Method = SigningVerificationState["required"][number];

const METHOD_COPY: Record<Method, { helper: string; label: string }> = {
  access_code: {
    helper: "The sender gave you this code separately, for example by phone.",
    label: "Access code",
  },
  account: {
    helper:
      "This document is signed with your own account here. Enter the password you sign in with.",
    label: "Password",
  },
  email_code: {
    helper: "We email a 6-digit code to the address this document was sent to.",
    label: "Code from your email",
  },
  // PetskySign: a code sent by WhatsApp to the number the sender has.
  whatsapp_code: {
    helper: "The 6-digit code arrives on your WhatsApp in a few seconds.",
    label: "Code from your WhatsApp",
  },
  // PetskySign: full name and CPF, checked against the CPF the sender has.
  identity: {
    helper: "The CPF must be the one the sender has for you.",
    label: "CPF",
  },
};

/** Matches EMAIL_CODE_RESEND_SECONDS on the server, which refuses sooner. */
const RESEND_SECONDS = 60;

/** The clipboard never changes whether it can be read; nothing to watch. */
const noopSubscribe = () => () => {};

/** "0:45" for the resend countdown. */
function formatCountdown(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** "07822016489" as "078.220.164-89" while it is typed. */
function formatCpfInput(value: string): string {
  const digits = value.replace(/\D/g, "").slice(0, 11);

  return digits
    .replace(/^(\d{3})(\d)/, "$1.$2")
    .replace(/^(\d{3})\.(\d{3})(\d)/, "$1.$2.$3")
    .replace(/\.(\d{3})(\d{1,2})$/, ".$1-$2");
}

export function SignerVerificationScreen({
  state,
  token,
}: {
  state: SigningVerificationState;
  token: string;
}) {
  const method = state.pending[0]!;
  const { logoUrl, productName } = useBranding();
  const [code, setCode] = useState("");
  const [email, setEmail] = useState("");
  const [fullName, setFullName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(
    state.emailCodeSentAt && method === "email_code"
      ? tr("A code was sent to {maskedEmail}.", {
          maskedEmail: state.maskedEmail,
        })
      : state.whatsappCodeSentAt && method === "whatsapp_code"
        ? tr("A code was sent to the WhatsApp {phone}.", {
            phone: state.maskedPhone ?? "",
          })
        : null,
  );
  const [isChecking, setIsChecking] = useState(false);
  const [isSending, setIsSending] = useState(false);
  // When the current code was sent (unix seconds), for the resend countdown.
  const [sentAt, setSentAt] = useState<number | null>(
    method === "whatsapp_code"
      ? state.whatsappCodeSentAt
      : method === "email_code"
        ? state.emailCodeSentAt
        : null,
  );
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const autoSent = useRef(false);
  const formRef = useRef<HTMLFormElement>(null);
  const canPaste = useSyncExternalStore(
    noopSubscribe,
    () => !!navigator.clipboard?.readText,
    () => false,
  );
  const base = `/api/signing/${encodeURIComponent(token)}`;
  const resendIn =
    sentAt === null ? 0 : Math.max(0, sentAt + RESEND_SECONDS - now);

  useEffect(() => {
    if (resendIn <= 0) return;
    const timer = window.setInterval(
      () => setNow(Math.floor(Date.now() / 1000)),
      1000,
    );
    return () => window.clearInterval(timer);
  }, [resendIn]);

  /** Pastes the code copied from WhatsApp or email, and goes on when whole. */
  async function pasteCode() {
    try {
      const digits = (await navigator.clipboard.readText())
        .replace(/\D/g, "")
        .slice(0, 6);

      if (digits.length === 0) {
        setError(tr("No code was found in what you copied."));
        return;
      }

      setError(null);
      setCode(digits);

      if (digits.length === 6) {
        // Let the field show the code before checking it.
        window.setTimeout(() => formRef.current?.requestSubmit(), 0);
      }
    } catch {
      setError(tr("Paste the code into the field instead."));
    }
  }

  // PetskySign: the WhatsApp step comes after the CPF, so whoever reaches it
  // is the signer, not a link preview. Send the code at once instead of
  // waiting for a tap; the server sends at most one a minute anyway.
  useEffect(() => {
    if (
      method !== "whatsapp_code" ||
      state.whatsappCodeSentAt !== null ||
      autoSent.current
    ) {
      return;
    }
    autoSent.current = true;
    void sendCode();
    // Once, on arrival at this step.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function sendCode() {
    setIsSending(true);
    setError(null);

    try {
      const response = await fetch(
        `${base}/verify/${method === "whatsapp_code" ? "whatsapp-code" : "email-code"}`,
        { method: "POST" },
      );
      const payload = (await response.json().catch(() => null)) as {
        error?: string;
        maskedEmail?: string;
        maskedPhone?: string;
        emailCodeSentAt?: number;
        whatsappCodeSentAt?: number;
      } | null;

      if (!response.ok) {
        setError(payload?.error ?? tr("The code could not be sent right now."));
        return;
      }

      const nowSeconds = Math.floor(Date.now() / 1000);
      setSentAt(
        payload?.whatsappCodeSentAt ?? payload?.emailCodeSentAt ?? nowSeconds,
      );
      setNow(nowSeconds);
      setNotice(
        method === "whatsapp_code"
          ? tr("A code was sent to the WhatsApp {phone}.", {
              phone: payload?.maskedPhone ?? state.maskedPhone ?? "",
            })
          : tr("A code was sent to {maskedEmail}.", {
              maskedEmail: payload?.maskedEmail ?? state.maskedEmail,
            }),
      );
    } catch {
      setError(tr("The code could not be sent right now."));
    } finally {
      setIsSending(false);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setIsChecking(true);
    setError(null);

    try {
      const response = await fetch(`${base}/verify`, {
        body: JSON.stringify(
          method === "account"
            ? { email, method, password: code }
            : method === "identity"
              ? { cpf: code, fullName, method }
              : { code, method },
        ),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      const payload = (await response.json().catch(() => null)) as {
        error?: string;
      } | null;

      if (!response.ok) {
        setError(
          payload?.error ?? tr("The code could not be checked right now."),
        );
        return;
      }

      // The page reads the new cookie and shows the next check or the
      // document.
      window.location.reload();
    } catch {
      setError(tr("The code could not be checked right now."));
    } finally {
      setIsChecking(false);
    }
  }

  const copy = METHOD_COPY[method];
  const step = state.required.indexOf(method) + 1;

  const isCode = method === "email_code" || method === "whatsapp_code";
  const total = state.required.length;

  return (
    <div className="flex min-h-dvh flex-col bg-(--shell-surface) sm:bg-(--shell-wash)">
      <header className="sticky top-0 z-10 border-b border-(--border) bg-(--shell-surface)/90 backdrop-blur supports-[backdrop-filter]:bg-(--shell-surface)/75">
        <div className="mx-auto flex w-full max-w-[520px] items-center gap-3 px-4 py-3">
          {logoUrl ? (
            // eslint-disable-next-line @next/next/no-img-element -- the house's logo, served by this site
            <img
              alt=""
              className="size-10 shrink-0 rounded-xl border border-(--border) bg-white object-contain p-1"
              src={logoUrl}
            />
          ) : (
            <span
              aria-hidden="true"
              className="inline-flex size-10 shrink-0 items-center justify-center rounded-xl bg-(--accent) text-base font-bold text-white"
            >
              {productName.trim().charAt(0).toUpperCase()}
            </span>
          )}
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-semibold leading-5 text-(--fg)">
              {productName}
            </p>
            <p className="flex items-center gap-1 text-xs font-medium text-(--accent)">
              <LockIcon
                aria-hidden="true"
                className="size-3"
                strokeWidth={2.4}
              />
              {tr("Secure signing")}
            </p>
          </div>
        </div>
      </header>
      <main className="mx-auto flex w-full max-w-[520px] flex-1 flex-col px-4 pb-8 pt-5 sm:justify-center sm:py-10">
        <section
          className="flex flex-col gap-5 sm:rounded-2xl sm:border sm:border-(--border) sm:bg-(--shell-surface) sm:p-8 sm:shadow-(--shadow-card)"
          data-animate="enter"
        >
          {total > 1 ? (
            <div className="flex flex-col gap-2">
              <span className="text-xs font-semibold uppercase tracking-wide text-(--tertiary)">
                {tr("Step {step} of {count}", { count: total, step })}
              </span>
              <div aria-hidden="true" className="flex gap-1.5">
                {state.required.map((item, index) => (
                  <span
                    className={`h-1.5 flex-1 rounded-full ${index < step ? "bg-(--accent)" : "bg-(--border)"}`}
                    key={item}
                  />
                ))}
              </div>
            </div>
          ) : null}
          <div className="flex items-start gap-3">
            <span
              aria-hidden="true"
              className="inline-flex size-10 shrink-0 items-center justify-center rounded-xl bg-(--accent-soft) text-(--accent)"
            >
              <ShieldCheckIcon className="size-5" strokeWidth={2.2} />
            </span>
            <div className="min-w-0">
              <h1 className="text-xl font-bold leading-tight tracking-[-0.02em] text-(--fg) sm:text-2xl">
                {tr("Confirm it's you")}
              </h1>
              <p className="mt-1 text-sm leading-6 text-(--secondary)">
                {tr(
                  "This keeps your data safe: only you can open this document.",
                )}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-3 rounded-xl border border-(--border) bg-(--accent-softer) px-3 py-3">
            <FileTextIcon
              aria-hidden="true"
              className="size-5 shrink-0 text-(--tertiary)"
            />
            <div className="min-w-0">
              <p className="line-clamp-2 text-sm font-semibold leading-5 text-(--fg)">
                {state.envelopeTitle}
              </p>
              <p className="truncate text-xs text-(--tertiary)">
                {tr("Sent by {sender}", { sender: state.senderName })}
              </p>
            </div>
          </div>
          <form
            className="flex flex-col gap-4"
            onSubmit={handleSubmit}
            ref={formRef}
          >
            {method === "account" ? (
              <FieldShell
                autoComplete="username"
                helper={tr("The address this document was sent to ({email}).", {
                  email: state.maskedEmail,
                })}
                label={tr("Email address")}
                name="signer-email"
                onChange={(event) => setEmail(event.target.value)}
                readOnly={false}
                type="email"
                value={email}
              />
            ) : null}
            {method === "identity" ? (
              <FieldShell
                autoComplete="name"
                helper={tr("As it is on your documents.")}
                label={tr("Full name")}
                name="signer-full-name"
                onChange={(event) => setFullName(event.target.value)}
                readOnly={false}
                type="text"
                value={fullName}
              />
            ) : null}
            <FieldShell
              autoComplete={
                method === "account"
                  ? "current-password"
                  : method === "identity"
                    ? "off"
                    : "one-time-code"
              }
              helper={isCode && notice ? undefined : tr(copy.helper)}
              inputClassName={
                isCode
                  ? "h-14 text-center text-2xl font-semibold tracking-[0.5em] tabular-nums"
                  : "h-12 text-base"
              }
              label={tr(copy.label)}
              inputMode={
                method === "identity" || isCode ? "numeric" : undefined
              }
              name="signer-code"
              onChange={(event) =>
                setCode(
                  method === "identity"
                    ? formatCpfInput(event.target.value)
                    : isCode
                      ? // A pasted code may come with spaces or a dash.
                        event.target.value.replace(/\D/g, "").slice(0, 6)
                      : event.target.value,
                )
              }
              placeholder={
                method === "identity"
                  ? "000.000.000-00"
                  : isCode
                    ? "••••••"
                    : undefined
              }
              readOnly={false}
              type={method === "account" ? "password" : "text"}
              value={code}
            />
            {isCode && canPaste ? (
              <button
                className="-mt-1 inline-flex h-11 items-center justify-center gap-2 rounded-xl border border-dashed border-(--border-strong) text-sm font-semibold text-(--accent) transition-colors hover:bg-(--accent-softer) active:bg-(--accent-soft-hover)"
                onClick={() => void pasteCode()}
                type="button"
              >
                <ClipboardPasteIcon aria-hidden="true" className="size-4" />
                {tr("Paste code")}
              </button>
            ) : null}
            {notice ? (
              <p className="notice notice-accent text-sm" role="status">
                {notice}
              </p>
            ) : null}
            {error ? (
              <p className="notice notice-danger text-sm" role="alert">
                {error}
              </p>
            ) : null}
            <div className="flex flex-col gap-2">
              <ShellButton
                disabled={
                  code.trim().length === 0 ||
                  (method === "account" && email.trim().length === 0) ||
                  (method === "identity" && fullName.trim().length === 0)
                }
                loading={isChecking}
                type="submit"
              >
                {tr("Continue")}
              </ShellButton>
              {isCode ? (
                <ShellButton
                  disabled={notice !== null && resendIn > 0}
                  loading={isSending}
                  onClick={sendCode}
                  variant="secondary"
                >
                  {notice && resendIn > 0
                    ? tr("Send a new code in {time}", {
                        time: formatCountdown(resendIn),
                      })
                    : notice
                      ? tr("Send a new code")
                      : method === "whatsapp_code"
                        ? tr("Send me a code on WhatsApp")
                        : tr("Email me a code")}
                </ShellButton>
              ) : null}
            </div>
          </form>
          <p className="flex items-start gap-2 text-xs leading-5 text-(--tertiary)">
            <LockIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
            {tr(
              "Electronic signature with legal validity (MP 2.200-2/2001). Your data is protected under the LGPD.",
            )}
          </p>
        </section>
      </main>
      <PublicLegalFooter />
    </div>
  );
}
