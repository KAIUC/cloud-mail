const mailbox = /^[A-Za-z0-9.!#$%&'*+/=?^_{}|~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const qqMailbox = /^[A-Za-z0-9._+-]+@(?:vip\.)?qq\.com$/i;
const contentHeader = /^(?:subject|mime-version|content-(?:type|transfer-encoding|disposition|language|description|id)):/i;

export function readQqSmtpConfig(value, account) {
	if (!value) return null;
	try {
		const defaults = account ? JSON.parse(account) : {};
		let settings;
		try {
			settings = JSON.parse(value.trim());
		} catch {
			settings = value;
		}
		if (typeof settings === 'string') settings = { authorizationCode: settings };
		const username = (settings?.username ?? defaults.username)?.trim();
		const destination = (settings?.destination ?? defaults.destination)?.trim();
		const authorizationCode = settings?.authorizationCode?.replace(/\s/g, '');
		if (username && qqMailbox.test(username) && destination && qqMailbox.test(destination) &&
			authorizationCode && /^[A-Za-z0-9_-]{8,128}$/.test(authorizationCode)) {
			return { username, destination, authorizationCode };
		}
	} catch {
		// The caller can report an invalid configuration without logging the secret.
	}
	return null;
}

export function buildQqForwardedMessage(raw, email, originalTo, { username, destination }) {
	const lineBreak = /\r?\n\r?\n/.exec(raw);
	if (!lineBreak) throw new Error('QQ SMTP: invalid MIME message');
	const originalHeaders = raw.slice(0, lineBreak.index)
		.replace(/\r\n|\n|\r/g, '\r\n')
		.split(/\r\n(?![ \t])/);
	const from = email.from?.address;
	const replyTo = email.replyTo?.find(entry => mailbox.test(entry.address || ''))?.address || from;
	const headers = [
		'From: Cloud Mail <' + username + '>',
		'To: <' + destination + '>',
		'Date: ' + new Date().toUTCString(),
		'Message-ID: <' + crypto.randomUUID() + '@' + username.split('@')[1] + '>',
		...originalHeaders.filter(header => contentHeader.test(header))
	];
	if (mailbox.test(replyTo || '')) headers.push('Reply-To: <' + replyTo + '>');
	if (mailbox.test(from || '')) headers.push('X-Original-From: <' + from + '>');
	if (mailbox.test(originalTo || '')) headers.push('X-Original-To: <' + originalTo + '>');
	return headers.join('\r\n') + '\r\n\r\n' + raw.slice(lineBreak.index + lineBreak[0].length);
}

export async function sendQqSmtp(socket, config, mime, timeoutMs = 15000) {
	void socket.closed.catch(() => {});
	let timer;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error('QQ SMTP: connection or command timed out')), timeoutMs);
	});
	try {
		await Promise.race([submit(socket, config, mime), timeout]);
	} finally {
		clearTimeout(timer);
		void socket.close().catch(() => {});
	}
}

async function submit(socket, { username, destination, authorizationCode }, mime) {
	const reader = socket.readable.getReader();
	const writer = socket.writable.getWriter();
	const decoder = new TextDecoder();
	const encoder = new TextEncoder();
	let buffer = '';
	let stage = 'greeting';

	async function expect(...codes) {
		while (true) {
			const end = buffer.indexOf('\r\n');
			if (end === -1) {
				const { value, done } = await reader.read();
				if (done || buffer.length > 8192) throw new Error('Incomplete SMTP reply');
				buffer += decoder.decode(value, { stream: true });
				continue;
			}
			const line = buffer.slice(0, end);
			buffer = buffer.slice(end + 2);
			const reply = /^(\d{3})([- ]|$)/.exec(line);
			if (!reply) throw new Error('Invalid SMTP reply');
			if (reply[2] === '-') continue;
			const code = Number(reply[1]);
			if (!codes.includes(code)) {
				throw new Error('QQ SMTP: ' + stage + ' rejected (' + code + ')');
			}
			return;
		}
	}

	async function command(label, line, ...codes) {
		stage = label;
		await writer.write(encoder.encode(line + '\r\n'));
		await expect(...codes);
	}

	try {
		await socket.opened;
		await expect(220);
		await command('EHLO', 'EHLO ' + username.split('@')[1], 250);
		await command('AUTH', 'AUTH LOGIN', 334);
		await command('AUTH username', btoa(username), 334);
		await command('AUTH authorization code', btoa(authorizationCode), 235);
		await command('MAIL FROM', 'MAIL FROM:<' + username + '> BODY=8BITMIME SMTPUTF8', 250);
		await command('RCPT TO', 'RCPT TO:<' + destination + '>', 250, 251);
		await command('DATA', 'DATA', 354);
		const data = mime.replace(/\r\n|\n|\r/g, '\r\n').replace(/(^|\r\n)\./g, '$1..');
		const ending = data.endsWith('\r\n') ? '.\r\n' : '\r\n.\r\n';
		stage = 'message body';
		await writer.write(encoder.encode(data + ending));
		await expect(250);
	} catch (error) {
		if (error instanceof Error && error.message.startsWith('QQ SMTP: ')) throw error;
		throw new Error('QQ SMTP: ' + stage + ' did not complete');
	} finally {
		reader.releaseLock();
		writer.releaseLock();
	}
}
