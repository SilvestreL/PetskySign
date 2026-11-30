import { type DbExecutor, getDb } from "./db/connection.ts";
import {
  renewRecipientDownloadLinks,
  type RenewedDownloadLinks,
} from "./downloads.ts";
import { getBranding } from "./settings.ts";
import { recordEmailSent } from "./services/audit.ts";
import { createEmailService, type EmailService } from "./services/email.ts";
import { withUserEmailLegalFooter } from "./services/email-legal-footer.ts";
import { RECIPIENT_DOWNLOAD_LINK_TTL_SECONDS } from "./types/domain.ts";
import { escapeHtml } from "./utils/html.ts";

const TTL_DAYS = RECIPIENT_DOWNLOAD_LINK_TTL_SECONDS / (24 * 60 * 60);

/** Sends fresh download links to the signer an expired link belonged to. */
export async function sendFreshDownloadLinks(
  token: string,
  {
    database = getDb(),
    emailService = createEmailService(),
  }: { database?: DbExecutor; emailService?: EmailService } = {},
): Promise<RenewedDownloadLinks> {
  const branding = await getBranding();

  return renewRecipientDownloadLinks(token, {
    database,
    async sendLinks({ envelope, evidenceUrl, signedUrl, signer }) {
      const subject = `Novos links para baixar "${envelope.title}"`;
      const textBody = [
        `Olá, ${signer.name},`,
        "",
        `Aqui estão novos links para baixar "${envelope.title}" no ${branding.productName}. Eles funcionam por ${String(TTL_DAYS)} dias.`,
        "",
        ...(signedUrl ? [`PDF assinado: ${signedUrl}`] : []),
        `Certificado: ${evidenceUrl}`,
        "",
        "Baixe e guarde os arquivos: eles são a sua cópia do registro.",
      ].join("\n");
      const htmlBody = [
        `<p>Olá, ${escapeHtml(signer.name)},</p>`,
        `<p>Aqui estão novos links para baixar &ldquo;${escapeHtml(envelope.title)}&rdquo; no ${escapeHtml(branding.productName)}. Eles funcionam por ${String(TTL_DAYS)} dias.</p>`,
        "<p>",
        signedUrl
          ? `<a href="${escapeHtml(signedUrl)}">Baixar o PDF assinado</a><br />`
          : "",
        `<a href="${escapeHtml(evidenceUrl)}">Baixar o certificado</a></p>`,
        "<p>Baixe e guarde os arquivos: eles são a sua cópia do registro.</p>",
      ].join("");
      const body = withUserEmailLegalFooter({ htmlBody, textBody }, branding);
      const delivery = await emailService.send({
        htmlBody: body.htmlBody,
        subject,
        template: "download_links",
        textBody: body.textBody,
        to: signer.email,
      });

      await recordEmailSent(
        {
          envelopeId: envelope.id,
          messageId: delivery.messageId,
          recipient: signer.email,
          signerId: signer.id,
          template: "download_links",
        },
        database,
      );
    },
  });
}
