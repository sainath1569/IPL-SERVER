// Email-safe HTML: tables + inline styles only, so Gmail/Outlook render it the same.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function layout({ preheader, heading, body, cta, after }) {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark light"><title>${esc(heading)}</title></head>
<body style="margin:0;padding:0;background:#0b0b0c;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0b0b0c;">
<tr><td align="center" style="padding:32px 16px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;">
    <tr><td style="padding:0 4px 20px;font-family:Georgia,'Times New Roman',serif;font-size:20px;font-weight:bold;color:#f4efe9;letter-spacing:.3px;">
      <span style="color:#d4202f;">&#9679;</span>&nbsp;Auction Room
    </td></tr>
    <tr><td style="background:#151517;border:1px solid #2a2a2e;border-radius:14px;overflow:hidden;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr><td style="height:4px;background:#d4202f;line-height:4px;font-size:0;">&nbsp;</td></tr>
        <tr><td style="padding:32px 32px 8px;font-family:Arial,Helvetica,sans-serif;">
          <h1 style="margin:0 0 16px;font-size:22px;line-height:1.3;color:#f4efe9;font-weight:bold;">${esc(heading)}</h1>
          ${body}
        </td></tr>
        <tr><td style="padding:16px 32px 8px;">
          <table role="presentation" cellpadding="0" cellspacing="0"><tr>
            <td style="background:#d4202f;border-radius:10px;">
              <a href="${esc(cta.href)}" style="display:inline-block;padding:14px 26px;font-family:Arial,Helvetica,sans-serif;font-size:15px;font-weight:bold;color:#ffffff;text-decoration:none;">${esc(cta.label)}</a>
            </td></tr></table>
        </td></tr>
        <tr><td style="padding:16px 32px 32px;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:1.6;color:#8d8a86;">
          ${after}
          <p style="margin:16px 0 0;">Button not working? Copy this link into your browser:<br>
          <a href="${esc(cta.href)}" style="color:#e2525d;word-break:break-all;">${esc(cta.href)}</a></p>
        </td></tr>
      </table>
    </td></tr>
    <tr><td style="padding:20px 4px 0;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.6;color:#6b6865;text-align:center;">
      Made with <span style="color:#d4202f;">&#10084;</span> by the R21 batch auction team
    </td></tr>
  </table>
</td></tr></table>
</body></html>`;
}

export function resetPasswordEmail({ name, link }) {
  const p = 'margin:0 0 12px;font-size:15px;line-height:1.6;color:#cfcac4;';
  return {
    subject: 'Reset your Auction Room password',
    text: `Hi ${name},\n\nWe got a request to reset your Auction Room password. Use this link within 30 minutes:\n${link}\n\nIf you did not ask for this, you can ignore this email. Your password stays the same.\n\n— Auction Room, R21 batch auction team`,
    html: layout({
      preheader: 'Use this link within 30 minutes to choose a new password.',
      heading: 'Reset your password',
      body: `<p style="${p}">Hi ${esc(name)},</p>
<p style="${p}">We got a request to reset the password for your Auction Room account. Click the button below to choose a new one.</p>`,
      cta: { href: link, label: 'Choose a new password' },
      after: `<p style="margin:0;">This link works for <strong style="color:#cfcac4;">30 minutes</strong> and can be used once. If you did not ask for this, ignore this email. Your password stays the same.</p>`,
    }),
  };
}
