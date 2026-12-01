import nodemailer from 'nodemailer';
import { config, smtpEnabled } from '../config.ts';

let transport: nodemailer.Transporter | null = null;

/**
 * Envoi d'un e-mail (SMTP facultatif). Sans SMTP, rien n'est envoyé : les liens d'invitation
 * et de réinitialisation sont alors affichés à l'administrateur, qui les transmet lui-même.
 */
export async function sendMail(to: string, subject: string, text: string): Promise<boolean> {
  if (!smtpEnabled()) return false;
  transport ??= nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.secure,
    auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  try {
    await transport.sendMail({ from: config.mailFrom, to, subject, text });
    return true;
  } catch (err) {
    console.error('Envoi e-mail impossible :', (err as Error).message);
    return false;
  }
}
