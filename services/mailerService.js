const dns = require('dns').promises;
const nodemailer = require('nodemailer');

/* ------------------------------------------------------------------ */
/* Mail-server detection                                               */
/* ------------------------------------------------------------------ */

// MX-record keyword -> SMTP server (business hosting & common providers)
const MX_PROVIDERS = [
  { match: /(google|googlemail)\.com\.?$/i, host: 'smtp.gmail.com', name: 'Google Workspace' },
  { match: /hostinger/i, host: 'smtp.hostinger.com', name: 'Hostinger' },
  { match: /protection\.outlook\.com|outlook\.com/i, host: 'smtp.office365.com', port: 587, name: 'Microsoft 365' },
  { match: /zoho/i, host: 'smtp.zoho.com', name: 'Zoho Mail' },
  { match: /titan\.email/i, host: 'smtp.titan.email', name: 'Titan' },
  { match: /secureserver\.net/i, host: 'smtpout.secureserver.net', name: 'GoDaddy' },
  { match: /yahoodns|yahoo/i, host: 'smtp.mail.yahoo.com', name: 'Yahoo' },
  { match: /icloud|me\.com/i, host: 'smtp.mail.me.com', port: 587, name: 'iCloud' },
  { match: /privateemail\.com/i, host: 'mail.privateemail.com', name: 'Namecheap Private Email' },
  // cPanel shared hosting: the server is mail.<your-domain>
  { match: /jellyfish\.systems|web-hosting\.com/i, cpanel: true, name: 'Namecheap hosting' },
  // Forwarding-only domains have no mailbox to send from
  { match: /eforward\d*\.registrar-servers\.com|forwardemail\.net|improvmx\.com/i, forwardOnly: true, name: 'email forwarding' }
];

// Free-mail domains that don't need an MX lookup
const DOMAIN_PROVIDERS = {
  'gmail.com': 'smtp.gmail.com',
  'googlemail.com': 'smtp.gmail.com',
  'outlook.com': 'smtp.office365.com',
  'hotmail.com': 'smtp.office365.com',
  'live.com': 'smtp.office365.com',
  'yahoo.com': 'smtp.mail.yahoo.com',
  'icloud.com': 'smtp.mail.me.com',
  'zoho.com': 'smtp.zoho.com'
};

/** Best-guess SMTP host for an email address: known provider, MX records, else cPanel's mail.<domain> */
async function detectSmtpHost(email) {
  const domain = String(email || '').split('@')[1]?.toLowerCase().trim();
  if (!domain) return { host: 'smtp.gmail.com' };
  if (DOMAIN_PROVIDERS[domain]) return { host: DOMAIN_PROVIDERS[domain] };
  try {
    const mx = await dns.resolveMx(domain);
    const exchanges = mx.sort((a, b) => a.priority - b.priority).map(r => r.exchange);
    for (const ex of exchanges) {
      const p = MX_PROVIDERS.find(prov => prov.match.test(ex));
      if (p && p.forwardOnly) return { host: null, forwardOnly: true, provider: p.name, domain };
      if (p && p.cpanel) return { host: await firstResolvable([`mail.${domain}`, domain]), provider: p.name, guessed: true, domain };
      if (p) return { host: p.host, port: p.port, provider: p.name };
    }
  } catch (e) { /* no MX / DNS error: fall through */ }
  return { host: await firstResolvable([`mail.${domain}`, domain]), provider: 'cPanel / own hosting', guessed: true, domain };
}

/** First host name that exists in DNS (cPanel servers are usually mail.<domain> or the domain itself) */
async function firstResolvable(hosts) {
  for (const h of hosts) {
    try { await dns.lookup(h); return h; } catch (e) { /* try next */ }
  }
  return hosts[0];
}

const isGmailHost = (host) => /(^|\.)gmail\.com$|googlemail\.com$/i.test(String(host || ''));

/**
 * Gmail shows App Passwords as "abcd efgh ijkl mnop" — remove those spaces.
 * Any other password is used exactly as typed (business passwords may contain spaces).
 */
function normalizePassword(pass, host) {
  const raw = String(pass || '');
  const compact = raw.replace(/\s+/g, '');
  if (isGmailHost(host) && /^[a-z]{16}$/i.test(compact)) return compact;
  return raw.replace(/^\s+|\s+$/g, '');
}

/* ------------------------------------------------------------------ */
/* Transport                                                           */
/* ------------------------------------------------------------------ */

function createTransporter({ host, port, secure, user, pass }) {
  const smtpHost = host ? host.trim() : 'smtp.gmail.com';
  const smtpPort = port ? parseInt(port, 10) : 465;
  const isSecure = secure !== undefined && secure !== null ? Boolean(secure) : smtpPort === 465;

  return nodemailer.createTransport({
    host: smtpHost,
    port: smtpPort,
    secure: isSecure,               // 465 = TLS from the start; 587/2525 = STARTTLS
    requireTLS: !isSecure,          // never send the password without encryption
    auth: { user: (user || '').trim(), pass: pass || '' },
    connectionTimeout: 10000,       // fail fast instead of hanging for 2 minutes
    greetingTimeout: 8000,
    socketTimeout: 30000,
    // Certificates are verified so passwords cannot be intercepted.
    // Escape hatch for private servers with self-signed certs: SMTP_ALLOW_SELF_SIGNED=true
    tls: { rejectUnauthorized: process.env.SMTP_ALLOW_SELF_SIGNED !== 'true' }
  });
}

/** Turns nodemailer errors into a message a user can act on */
function explainSmtpError(err, { host, port, email }) {
  const msg = String((err && err.message) || err || '');
  const code = (err && (err.code || err.responseCode)) || '';
  if (code === 'EAUTH' || /535|534|authentication|invalid login|username and password/i.test(msg)) {
    return isGmailHost(host)
      ? 'Wrong email or password. Gmail needs a 16-letter App Password (not your normal password): myaccount.google.com/apppasswords'
      : `Wrong email or password for ${email}. Use the same password you use to log in to webmail.`;
  }
  const alt = msg.match(/altnames:\s*([^\s,]+)/i) || msg.match(/DNS:([^\s,]+)/i);
  if (/altnames|certificate|self[- ]signed|CERT_|UNABLE_TO_VERIFY/i.test(msg)) {
    const suggest = alt ? alt[1].replace(/^\*\./, '') : null;
    return `The mail server's security certificate doesn't match "${host}".` +
      (suggest ? ` Try the server name "${suggest}" in Custom SMTP settings.` : ' Use the exact SMTP server name from your hosting panel.');
  }
  if (code === 'EDNS' || /ENOTFOUND|getaddrinfo/i.test(msg)) {
    return `The mail server "${host}" doesn't exist. Check the SMTP server name in your hosting panel (Email accounts → Connect devices).`;
  }
  return `Could not connect to ${host}:${port} (${msg.replace(/^Error:\s*/, '') || code}).`;
}

const isNetworkError = (err) => {
  const code = (err && err.code) || '';
  const msg = String((err && err.message) || '');
  return ['ETIMEDOUT', 'ECONNECTION', 'ESOCKET', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH'].includes(code)
    || /timeout|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH/i.test(msg);
};

/**
 * Finds working SMTP settings for a mailbox and verifies the login.
 * host/port are optional: they are auto-detected from the email address when missing.
 * Returns { host, port, secure, pass, provider }.
 */
async function connectSmtp({ email, pass, host, port }) {
  let provider;
  let guessedFor = null;
  let smtpHost = (host || '').trim();
  let preferredPort = port ? parseInt(port, 10) : null;
  if (!smtpHost) {
    const detected = await detectSmtpHost(email);
    if (detected.forwardOnly) {
      const e = new Error(`${detected.domain} only forwards incoming email to another inbox, so it has no mailbox to send from. ` +
        'Create a real mailbox for this address at your email provider (or connect the inbox the mail is forwarded to).');
      e.userFacing = true;
      throw e;
    }
    smtpHost = detected.host;
    provider = detected.provider;
    guessedFor = detected.guessed ? detected.domain : null;
    if (!preferredPort && detected.port) preferredPort = detected.port;
  }
  const ports = preferredPort ? [preferredPort] : [465, 587, 2525];
  const password = normalizePassword(pass, smtpHost);

  const networkFailures = [];
  for (const p of ports) {
    const secure = p === 465;
    const transporter = createTransporter({ host: smtpHost, port: p, secure, user: email, pass: password });
    try {
      await transporter.verify();
      return { host: smtpHost, port: p, secure, pass: password, provider };
    } catch (err) {
      if (!isNetworkError(err)) {
        let text = explainSmtpError(err, { host: smtpHost, port: p, email });
        if (guessedFor && /doesn't exist|certificate/.test(text)) {
          text = `Couldn't find the mail server for ${guessedFor} automatically. Open your hosting panel → Email Accounts → ` +
            '"Connect Devices" (cPanel) and enter the "Outgoing server" name and port in Custom SMTP settings ' +
            '(on Namecheap it looks like server123.web-hosting.com).';
        }
        const e = new Error(text);
        e.userFacing = true;
        throw e;
      }
      networkFailures.push(p);
    } finally {
      transporter.close();
    }
  }

  if (guessedFor) {
    const g = new Error(`Couldn't find the mail server for ${guessedFor} automatically. Open your hosting panel → Email Accounts → ` +
      '"Connect Devices" (cPanel) and enter the "Outgoing server" name and port in Custom SMTP settings ' +
      '(Namecheap: server123.web-hosting.com, Hostinger: smtp.hostinger.com).');
    g.userFacing = true;
    throw g;
  }
  const e = new Error(
    `Could not reach ${smtpHost} on port ${networkFailures.join(', ')}. ` +
    'Check the SMTP server name and port in your hosting panel. If they are correct, the SendEO server may be ' +
    "blocked from opening email connections (some hosting plans block ports 465/587)."
  );
  e.userFacing = true;
  e.network = true;
  throw e;
}

/** Kept for older callers */
async function verifySmtpCredentials(options) {
  const transporter = createTransporter(options);
  try {
    await transporter.verify();
  } finally {
    transporter.close();
  }
  return true;
}

/**
 * Sends email via SMTP (Gmail, Workspace, or a business mailbox) with attachment support
 */
async function sendSmtpEmail({ fromName, fromEmail, pass, host, port, secure, toEmail, subject, htmlBody, textBody, attachments = [] }) {
  const transporter = createTransporter({ host, port, secure, user: fromEmail, pass });
  const senderHeader = fromName ? { name: fromName, address: fromEmail } : fromEmail;

  const mailAttachments = (attachments || []).map(att => (att.buffer
    ? { filename: att.filename || 'attachment.pdf', content: att.buffer }
    : { filename: att.filename || att.name || 'attachment.pdf', path: att.url || att.secureUrl || att.path }));

  try {
    return await transporter.sendMail({
      from: senderHeader,
      to: toEmail,
      subject,
      text: textBody || htmlBody.replace(/<[^>]*>?/gm, ''),
      html: htmlBody,
      attachments: mailAttachments.length > 0 ? mailAttachments : undefined
    });
  } catch (err) {
    const friendly = new Error(explainSmtpError(err, { host, port, email: fromEmail }));
    throw friendly;
  } finally {
    transporter.close();
  }
}

module.exports = {
  createTransporter,
  verifySmtpCredentials,
  connectSmtp,
  detectSmtpHost,
  normalizePassword,
  sendSmtpEmail
};
