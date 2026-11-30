import nodemailer from 'nodemailer';
import { config } from '../config.js';

export interface Mail { to: string; subject: string; text: string; }
export interface Mailer { send(m: Mail): Promise<void>; outbox: Mail[]; }

/** SMTP mailer when SMTP_URL is set; otherwise logs to the console (dev) and keeps an outbox (tests). */
export function createMailer(): Mailer {
  const outbox: Mail[] = [];
  const transport = config.smtpUrl ? nodemailer.createTransport(config.smtpUrl) : null;
  return {
    outbox,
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
