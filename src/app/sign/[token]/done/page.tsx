import { BrandingProvider } from "@/components/layout/branding-provider";
import { SigningDoneShell } from "@/components/signing/signing-done-shell";
import { getDb } from "@/lib/db/connection";
import {
  applyDocumentBranding,
  getDocumentBranding,
} from "@/lib/petsky/document-branding";
import {
  formatCompletionDate,
  getSignerCompletionForToken,
  isCopyLocked,
} from "@/lib/petsky/signer-completion";
import { hashOpaqueToken } from "@/lib/services/opaque-tokens";
import { getBranding } from "@/lib/settings";
import {
  readVerifiedMethods,
  verificationCookieName,
} from "@/lib/signer-checks";
import { cookies } from "next/headers";

type SignDonePageProps = {
  params: Promise<{ token: string }>;
};

export default async function SignDonePage({ params }: SignDonePageProps) {
  const { token } = await params;
  const database = getDb();
  // PetskySign: what this signer may see and download now, found from their
  // signing link (signer-completion.ts). Nothing is read from the query
  // string: a link made up on this domain cannot put a title or another
  // business's name on this page. A link that matches no signer only gets
  // the plain confirmation.
  const completion = await getSignerCompletionForToken(token, {
    database,
  }).catch(() => null);
  const documentBranding = completion
    ? await getDocumentBranding(completion.envelopeId, database).catch(
        () => null,
      )
    : null;
  const signingBase = `/api/signing/${encodeURIComponent(token)}`;
  const downloadBase = `${signingBase}/download`;
  // The sender asked for the CPF or a code: the copy needs it again in this
  // browser.
  const tokenHash = hashOpaqueToken(token);
  const copyLocked =
    completion !== null &&
    isCopyLocked(
      completion,
      readVerifiedMethods(
        tokenHash,
        (await cookies()).get(verificationCookieName(tokenHash))?.value,
      ),
    );

  return (
    <BrandingProvider
      branding={applyDocumentBranding(await getBranding(), documentBranding)}
    >
      <SigningDoneShell
        completion={
          completion
            ? {
                awaitingCount: completion.awaitingCount,
                certificateUrl: completion.downloadAvailable
                  ? `${downloadBase}/certificate`
                  : null,
                copyUnlock:
                  copyLocked && completion.copyCheck
                    ? {
                        check: completion.copyCheck,
                        codeUrl: `${signingBase}/copy/code`,
                        destination: completion.copyCodeDestination,
                        url: `${signingBase}/copy`,
                      }
                    : null,
                completedAtLabel: completion.completedAt
                  ? formatCompletionDate(completion.completedAt)
                  : null,
                downloadUntilLabel: completion.downloadUntil
                  ? formatCompletionDate(completion.downloadUntil)
                  : null,
                signedAtLabel: completion.signedAt
                  ? formatCompletionDate(completion.signedAt)
                  : null,
                signedPdfSha256: completion.signedPdfSha256,
                signedPdfUrl: completion.downloadAvailable
                  ? `${downloadBase}/signed`
                  : null,
                signerName: completion.signerName,
              }
            : null
        }
        deliveryChannel={documentBranding?.deliveryChannel ?? "email"}
        envelopeTitle={completion?.title ?? null}
      />
    </BrandingProvider>
  );
}
