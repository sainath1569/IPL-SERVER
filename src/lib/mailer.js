import nodemailer from 'nodemailer';
import { config } from '../config.js';

let transport = null;

export async function sendMail({ to, subject, html, text }) {
  if (!config.smtp.host || !config.smtp.user) {
    console.log(`[mail] SMTP not configured. Would send to ${to}: ${subject}\n${text || html}`);
    return false;
  }
  if (!transport) {
    transport = nodemailer.createTransport({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.port === 465,
      auth: { user: config.smtp.user, pass: config.smtp.pass },
    });
  }
  await transport.sendMail({ from: config.smtp.from, to, subject, html, text });
  return true;
}
