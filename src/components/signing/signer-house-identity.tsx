"use client";

import { LockIcon } from "lucide-react";

import { useBranding } from "@/components/layout/branding-provider";
import { cn } from "@/lib/cn";
import { tr } from "@/lib/petsky/locale";

/**
 * PetskySign: who is asking for the signature, at the top of every page the
 * signer sees. The house's logo sits in a framed tile (square or wide logos
 * both fit), with its name and "Secure signing" beside it, instead of a bare
 * picture floating in the corner.
 */
export function SignerHouseIdentity({ className }: { className?: string }) {
  const { logoUrl, productName } = useBranding();

  return (
    <div className={cn("flex min-w-0 items-center gap-3", className)}>
      {logoUrl ? (
        <span className="flex h-11 min-w-11 max-w-[7.5rem] shrink-0 items-center justify-center overflow-hidden rounded-xl border border-(--border) bg-white p-1 shadow-(--shadow-card)">
          {/* eslint-disable-next-line @next/next/no-img-element -- the house's logo, served by this site */}
          <img
            alt=""
            className="h-full w-auto max-w-full rounded-lg object-contain"
            src={logoUrl}
          />
        </span>
      ) : (
        <span
          aria-hidden="true"
          className="inline-flex size-11 shrink-0 items-center justify-center rounded-xl bg-(--accent) text-lg font-bold text-white shadow-(--shadow-card)"
        >
          {productName.trim().charAt(0).toUpperCase()}
        </span>
      )}
      <div className="min-w-0">
        <p className="truncate text-[0.9375rem] font-semibold leading-5 text-(--fg)">
          {productName}
        </p>
        <p className="mt-0.5 flex items-center gap-1 text-xs font-medium text-(--accent)">
          <LockIcon aria-hidden="true" className="size-3" strokeWidth={2.4} />
          {tr("Secure signing")}
        </p>
      </div>
    </div>
  );
}

/** The bar every signer page starts with: the house, fixed at the top. */
export function SignerHeader({ children }: { children?: React.ReactNode }) {
  return (
    <header className="sticky top-0 z-20 border-b border-(--border) bg-(--shell-surface)/90 backdrop-blur supports-[backdrop-filter]:bg-(--shell-surface)/75">
      <div className="mx-auto flex w-full max-w-[640px] items-center justify-between gap-3 px-4 py-3">
        <SignerHouseIdentity />
        {children}
      </div>
    </header>
  );
}
