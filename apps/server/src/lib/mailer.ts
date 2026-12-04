import nodemailer from 'nodemailer';
import { config } from '../config.js';

export interface Mail { to: string; subject: string; text: string; }
export interface Mailer { send(m: Mail): Promise<void>; outbox: Mail[]; configured: boolean; }

/** SMTP mailer when SMTP_URL is set; otherwise logs to the console (dev) and keeps an outbox (tests). */
export function createMailer(): Mailer {
  const outbox: Mail[] = [];
  const transport = config.smtpUrl ? nodemailer.createTransport(config.smtpUrl) : null;
  if (!config.isTest) {
    if (!transport) {
      console.warn('[mail] SMTP_URL is not set: emails (password reset links) are NOT sent, only printed here. Run set-email.ps1 to set it up.');
    } else {
      // Say at startup whether the mail server accepts our login, so a bad app password shows up in the logs.
      transport.verify().then(
        () => console.log('[mail] SMTP ready'),
        (e: Error) => console.error(`[mail] SMTP login failed: ${e.message}. Check SMTP_URL (run set-email.ps1 again).`),
      );
    }
  }
  return {
    outbox,
    configured: !!transport,
    async send(m) {
      outbox.push(m);
      if (outbox.length > 200) outbox.shift();
      if (transport) {
        await transport.sendMail({ from: config.mailFrom, to: m.to, subject: m.subject, text: m.text });
      } else if (!config.isTest) {
        console.log(`[mail:dev] to=${m.to} subject="${m.subject}"\n${m.text}`);
      }
    },
  };
}
