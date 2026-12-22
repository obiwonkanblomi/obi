const nodemailer = require('nodemailer');
require('dotenv').config();

const transporter = nodemailer.createTransport({
  host: 'smtp.resend.com',
  port: 465,
  secure: true,
  auth: {
    user: 'resend',
    pass: process.env.RESEND_API_KEY,
  },
});

const FROM = `${process.env.FROM_NAME} <${process.env.FROM_EMAIL}>`;

async function sendEmail({ to, subject, html, text }) {
  if (to?.endsWith("@obi.lat")) {
    console.log(`⚠ Skipping email to ${to} — obi.lat mail server not live yet`);
    return { success: false, reason: "obi.lat not live" };
  }
  try {
    const info = await transporter.sendMail({
      from: FROM, to, subject, html, text,
    });
    console.log(`✉ Email sent to ${to}: ${subject}`);
    return { success: true, messageId: info.messageId };
  } catch (error) {
    console.error('Email error:', error.message);
    return { success: false, error: error.message };
  }
}

async function sendWelcomeEmail(user) {
  const isObiEmail = user.email === user.obiEmail;
  return sendEmail({
    to: user.email,
    subject: 'Welcome to Obi — Your content is protected.',
    text: `
Welcome to Obi, @${user.username}

Your account is set up and your content protection is active.

Username: @${user.username}
Obi Email: ${user.obiEmail}
${!isObiEmail ? `Account Email: ${user.email}` : ''}

Every post you mark as protected is cryptographically
fingerprinted and legally registered as yours the moment
you publish.

Your content. Your rights.
— Obi Platform (obi.lat)
    `.trim(),
    html: `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8">
<style>
  body{margin:0;padding:0;background:#0A0A0A;
    font-family:-apple-system,sans-serif;color:#FFFFFF;}
  .wrap{max-width:560px;margin:0 auto;padding:40px 20px;}
  .logo{font-size:24px;font-weight:700;letter-spacing:4px;
    margin-bottom:32px;}
  .card{background:#141414;border:1px solid #2A2A2A;
    border-radius:16px;padding:32px;margin-bottom:24px;}
  h1{font-size:22px;font-weight:700;margin:0 0 12px 0;}
  p{font-size:14px;line-height:1.6;color:#888888;margin:0 0 16px 0;}
  .row{padding:10px 0;border-bottom:1px solid #1A1A1A;}
  .row:last-child{border-bottom:none;}
  .lbl{font-size:10px;text-transform:uppercase;
    letter-spacing:.5px;color:#444;}
  .val{font-size:13px;color:#FFF;margin-top:2px;}
  .blue{color:#3D8EFF;font-weight:600;}
  .feat{display:flex;gap:12px;margin-bottom:16px;}
  .feat-icon{font-size:18px;flex-shrink:0;margin-top:2px;}
  .feat h3{font-size:14px;font-weight:600;margin:0 0 4px 0;}
  .feat p{font-size:13px;color:#666;margin:0;}
  .accent{border-left:2px solid #3D8EFF;padding-left:16px;
    margin-bottom:24px;}
  .footer{font-size:12px;color:#333;text-align:center;
    line-height:1.6;}
  .footer a{color:#444;text-decoration:none;}
</style>
</head>
<body>
<div class="wrap">
  <div class="logo">OBI·</div>
  <div class="card">
    <h1>Welcome, @${user.username}</h1>
    <p>Your account is set up and content protection is active.
    Every protected post is cryptographically fingerprinted
    and legally registered as yours the moment you publish.</p>
    <div class="row">
      <div class="lbl">Username</div>
      <div class="val">@${user.username}</div>
    </div>
    <div class="row">
      <div class="lbl">Obi Email</div>
      <div class="val blue">${user.obiEmail}</div>
    </div>
    ${!isObiEmail ? `
    <div class="row">
      <div class="lbl">Account Email</div>
      <div class="val">${user.email}</div>
    </div>` : ''}
  </div>
  <div class="card">
    <p style="font-size:11px;text-transform:uppercase;
      letter-spacing:.5px;color:#444;margin-bottom:20px;">
      What Obi does for you
    </p>
    <div class="feat">
      <div class="feat-icon">◆</div>
      <div>
        <h3>Cryptographic fingerprinting</h3>
        <p>Every protected post gets a SHA-256 fingerprint —
          a unique digital signature proving when you created it.</p>
      </div>
    </div>
    <div class="feat">
      <div class="feat-icon">▣</div>
      <div>
        <h3>Legal ownership certificate</h3>
        <p>Your Digital Data Card holds certificates for every
          protected post. Download as PDF — printable legal evidence.</p>
      </div>
    </div>
    <div class="feat">
      <div class="feat-icon">◈</div>
      <div>
        <h3>Three-tier ownership</h3>
        <p>Protected, Shareable, or Fair Use — you decide exactly
          how your content can be used.</p>
      </div>
    </div>
    <div class="feat">
      <div class="feat-icon">◎</div>
      <div>
        <h3>Privacy by design</h3>
        <p>Your @obi.lat email keeps your personal email private.
          Obi never sells your data.</p>
      </div>
    </div>
  </div>
  <div class="accent">
    <p style="color:#FFF;font-size:13px;margin:0;">
      <strong>Your content. Your rights.</strong><br>
      Questions? <a href="mailto:legal@obi.lat"
        style="color:#3D8EFF;">legal@obi.lat</a>
    </p>
  </div>
  <div class="footer">
    Obi Platform — obi.lat<br>
    <a href="#">Unsubscribe</a> ·
    <a href="#">Privacy Policy</a>
  </div>
</div>
</body>
</html>
    `,
  });
}

async function sendCertificateEmail(user, post) {
  return sendEmail({
    to: user.email,
    subject: `Ownership certificate issued — ${post.fingerprint.slice(0, 16)}`,
    text: `
Certificate Issued — Obi

Owner: @${user.username}
Fingerprint: ${post.fingerprint}
Caption: ${post.caption || '[Media post]'}
Issued: ${new Date().toLocaleString()}

Download your full certificate PDF from the Obi app.
— Obi Platform (obi.lat)
    `.trim(),
    html: `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8">
<style>
  body{margin:0;padding:0;background:#0A0A0A;
    font-family:-apple-system,sans-serif;color:#FFFFFF;}
  .wrap{max-width:560px;margin:0 auto;padding:40px 20px;}
  .logo{font-size:24px;font-weight:700;letter-spacing:4px;
    margin-bottom:32px;}
  .card{background:#141414;border:1px solid #2A2A2A;
    border-radius:16px;padding:32px;margin-bottom:24px;}
  h1{font-size:20px;font-weight:700;margin:0 0 8px 0;}
  p{font-size:14px;line-height:1.6;color:#888888;margin:0 0 16px 0;}
  .mono{font-family:'Courier New',monospace;font-size:11px;
    color:#3D8EFF;word-break:break-all;line-height:1.8;}
  .row{padding:10px 0;border-bottom:1px solid #1A1A1A;}
  .row:last-child{border-bottom:none;}
  .lbl{font-size:10px;text-transform:uppercase;
    letter-spacing:.5px;color:#444;}
  .val{font-size:13px;color:#FFF;margin-top:2px;}
  .footer{font-size:12px;color:#333;text-align:center;}
</style>
</head>
<body>
<div class="wrap">
  <div class="logo">OBI·</div>
  <div class="card">
    <h1>Certificate Issued</h1>
    <p>A new ownership certificate has been issued
      for your protected content.</p>
    <div class="row">
      <div class="lbl">Owner</div>
      <div class="val">@${user.username}</div>
    </div>
    <div class="row">
      <div class="lbl">SHA-256 Fingerprint</div>
      <div class="mono">${post.fingerprint}</div>
    </div>
    <div class="row">
      <div class="lbl">Caption</div>
      <div class="val">${post.caption
        ? post.caption.substring(0, 100) +
          (post.caption.length > 100 ? '...' : '')
        : '[Media post]'}</div>
    </div>
    <div class="row">
      <div class="lbl">Issued</div>
      <div class="val">${new Date().toLocaleString('en-US', {
        month: 'long', day: 'numeric', year: 'numeric',
        hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
      })}</div>
    </div>
  </div>
  <p style="font-size:12px;color:#444;text-align:center;">
    Download your full certificate PDF anytime from the Obi app.<br>
    <a href="mailto:legal@obi.lat"
      style="color:#3D8EFF;">legal@obi.lat</a>
  </p>
  <div class="footer">Obi Platform — obi.lat</div>
</div>
</body>
</html>
    `,
  });
}

async function sendDmcaAlertEmail(user, match) {
  return sendEmail({
    to: user.email,
    subject: 'Unauthorized copy detected — DMCA notice filed',
    text: `
Unauthorized copy detected — DMCA notice filed

Your content was found posted without authorization.
A DMCA takedown notice has been automatically filed.

Found at: ${match.matchUrl}
Confidence: ${match.confidence}%

Questions? legal@obi.lat
— Obi Platform (obi.lat)
    `.trim(),
    html: `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8">
<style>
  body{margin:0;padding:0;background:#0A0A0A;
    font-family:-apple-system,sans-serif;color:#FFF;}
  .wrap{max-width:560px;margin:0 auto;padding:40px 20px;}
  .logo{font-size:24px;font-weight:700;letter-spacing:4px;
    margin-bottom:32px;}
  .card{background:#141414;border:1px solid #2A2A2A;
    border-radius:16px;padding:32px;margin-bottom:24px;}
  .alert{background:#1A0A0A;border-left:2px solid #ff4444;
    padding:16px;border-radius:8px;margin-bottom:24px;}
  h1{font-size:20px;font-weight:700;margin:0 0 8px 0;}
  p{font-size:14px;line-height:1.6;color:#888;margin:0 0 16px 0;}
  .row{padding:10px 0;border-bottom:1px solid #1A1A1A;}
  .row:last-child{border-bottom:none;}
  .lbl{font-size:10px;text-transform:uppercase;
    letter-spacing:.5px;color:#444;}
  .val{font-size:13px;color:#FFF;margin-top:2px;}
  .footer{font-size:12px;color:#333;text-align:center;}
</style>
</head>
<body>
<div class="wrap">
  <div class="logo">OBI·</div>
  <div class="card">
    <div class="alert">
      <h1 style="color:#ff4444;margin:0 0 4px 0;">
        Unauthorized copy detected
      </h1>
      <p style="color:#ff8888;margin:0;font-size:13px;">
        Obi's crawler found your protected content
        posted without authorization.
      </p>
    </div>
    <p>A DMCA takedown notice has been automatically
      filed on your behalf.</p>
    <div class="row">
      <div class="lbl">Found At</div>
      <div class="val">${match.matchUrl}</div>
    </div>
    <div class="row">
      <div class="lbl">Match Confidence</div>
      <div class="val">${match.confidence}%</div>
    </div>
    <div class="row">
      <div class="lbl">Action Taken</div>
      <div class="val">DMCA notice filed automatically</div>
    </div>
  </div>
  <p style="font-size:12px;color:#444;text-align:center;">
    <a href="mailto:legal@obi.lat"
      style="color:#3D8EFF;">legal@obi.lat</a>
  </p>
  <div class="footer">Obi Platform — obi.lat</div>
</div>
</body>
</html>
    `,
  });
}

async function sendPasswordResetEmail(user, resetToken) {
  return sendEmail({
    to: user.email,
    subject: 'Reset your Obi password',
    text: `
Reset your Obi password

Visit this link to reset (expires in 1 hour):
${process.env.APP_URL || 'https://obi.lat'}/reset?token=${resetToken}

If this wasn't you, ignore this email.
— Obi Platform
    `.trim(),
    html: `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8">
<style>
  body{margin:0;padding:0;background:#0A0A0A;
    font-family:-apple-system,sans-serif;color:#FFF;}
  .wrap{max-width:560px;margin:0 auto;padding:40px 20px;}
  .logo{font-size:24px;font-weight:700;letter-spacing:4px;
    margin-bottom:32px;}
  .card{background:#141414;border:1px solid #2A2A2A;
    border-radius:16px;padding:32px;margin-bottom:24px;}
  h1{font-size:20px;font-weight:700;margin:0 0 8px 0;}
  p{font-size:14px;line-height:1.6;color:#888;margin:0 0 16px 0;}
  .btn{display:inline-block;background:#FFF;color:#000;
    font-weight:700;font-size:14px;padding:14px 28px;
    border-radius:12px;text-decoration:none;margin-top:8px;}
  .footer{font-size:12px;color:#333;text-align:center;}
</style>
</head>
<body>
<div class="wrap">
  <div class="logo">OBI·</div>
  <div class="card">
    <h1>Reset your password</h1>
    <p>Someone requested a password reset for
      @${user.username}. If this wasn't you,
      ignore this email. Link expires in 1 hour.</p>
    <a href="${process.env.APP_URL || 'https://obi.lat'}/reset?token=${resetToken}"
      class="btn">Reset Password</a>
  </div>
  <div class="footer">Obi Platform — obi.lat</div>
</div>
</body>
</html>
    `,
  });
}

module.exports = {
  sendEmail,
  sendWelcomeEmail,
  sendCertificateEmail,
  sendDmcaAlertEmail,
  sendPasswordResetEmail,
};
