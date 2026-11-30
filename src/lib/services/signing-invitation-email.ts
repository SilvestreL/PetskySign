import { type Branding } from "../branding.ts";
import { formatDeadline } from "../envelope-deadline.ts";
import { escapeHtml } from "../utils/html.ts";
import { withUserEmailLegalFooter } from "./email-legal-footer.ts";
import { type TransactionalEmailMessage } from "./email.ts";

type SigningInvitationEmailInput = {
  branding: Branding;
  envelopeTitle: string;
  /** The envelope's deadline, when it has one. */
  expiresAt?: number | null;
  senderName: string;
  signerEmail: string;
  signerName: string;
  signingUrl: string;
};

/** "This request expires on …", or nothing for an envelope with no deadline. */
export function buildDeadlineLine(
  expiresAt: number | null | undefined,
): string | null {
  return typeof expiresAt === "number"
    ? `Este pedido vence em ${formatDeadline(expiresAt)}.`
    : null;
}

export function buildSigningInvitationEmail(
  input: SigningInvitationEmailInput,
): TransactionalEmailMessage {
  const { productName } = input.branding;
  const subject = `${input.senderName} pediu sua assinatura em "${input.envelopeTitle}"`;
  const deadlineLine = buildDeadlineLine(input.expiresAt);
  const textBody = [
    `Olá, ${input.signerName},`,
    "",
    `${input.senderName} enviou "${input.envelopeTitle}" para você pelo ${productName}.`,
    "",
    "Leia e assine o documento aqui:",
    input.signingUrl,
    ...(deadlineLine ? ["", deadlineLine] : []),
    "",
    `Você não precisa de conta no ${productName} para assinar.`,
    "Se receber um link mais novo, de convite ou lembrete, use o mais recente.",
  ].join("\n");
  const htmlBody = [
    `<p>Olá, ${escapeHtml(input.signerName)},</p>`,
    `<p>${escapeHtml(input.senderName)} enviou &ldquo;${escapeHtml(input.envelopeTitle)}&rdquo; para você pelo ${escapeHtml(productName)}.</p>`,
    `<p><a href="${escapeHtml(input.signingUrl)}">Ler e assinar o documento</a></p>`,
    deadlineLine ? `<p>${escapeHtml(deadlineLine)}</p>` : "",
    `<p>Você não precisa de conta no ${escapeHtml(productName)} para assinar.</p>`,
    "<p>Se receber um link mais novo, de convite ou lembrete, use o mais recente.</p>",
  ].join("");
  const legalFooter = withUserEmailLegalFooter(
    {
      htmlBody,
      textBody,
    },
    input.branding,
  );

  return {
    htmlBody: legalFooter.htmlBody,
    subject,
    template: "signing_invitation",
    textBody: legalFooter.textBody,
    to: input.signerEmail,
  };
}
