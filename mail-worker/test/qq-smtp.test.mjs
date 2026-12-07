import assert from 'node:assert/strict';
import test from 'node:test';
import { buildQqForwardedMessage, readQqSmtpConfig, sendQqSmtp } from '../src/utils/qq-smtp.js';

const config = { username: 'sender@qq.com', destination: 'reader@qq.com', authorizationCode: 'example123456789' };

function mockSmtp({ authReply = '235 accepted\r\n' } = {}) {
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();
	const commands = [];
	const replies = [
		['250-8BITMIME\r\n250-SMTP', 'UTF8\r\n250 AUTH LOGIN\r\n'],
		['334 user\r\n'], ['334 password\r\n'], [authReply], ['250 sender\r\n'],
		['250 recipient\r\n'], ['354 continue\r\n'], ['250 queued\r\n']
	];
	let server;
	let closed = false;
	const socket = {
		opened: Promise.resolve(),
		closed: Promise.resolve(),
		readable: new ReadableStream({
			start(controller) {
				server = controller;
				server.enqueue(encoder.encode('220 ready\r\n'));
			}
		}),
		writable: new WritableStream({
			write(chunk) {
				commands.push(decoder.decode(chunk));
				for (const reply of replies[commands.length - 1]) server.enqueue(encoder.encode(reply));
			}
		}),
		async close() {
			closed = true;
			server.close();
		}
	};
	return { socket, commands, isClosed: () => closed };
}

test('SMTP config limits sender and destination to QQ accounts', () => {
	assert.deepEqual(readQqSmtpConfig(JSON.stringify(config)), config);
	assert.equal(readQqSmtpConfig('not JSON'), null);
	assert.equal(readQqSmtpConfig(JSON.stringify({ ...config, destination: 'arbitrary@example.com' })), null);
	assert.equal(readQqSmtpConfig(JSON.stringify({ ...config, username: 'user@qq.com\r\nFROM:' })), null);
});

test('a standalone QQ authorization code can use the separate account configuration', () => {
	const account = JSON.stringify({ username: config.username, destination: config.destination });
	assert.deepEqual(readQqSmtpConfig('example1234 56789\n', account), config);
	assert.deepEqual(readQqSmtpConfig(JSON.stringify(config.authorizationCode), account), config);
	assert.equal(readQqSmtpConfig('{broken json}', account), null);
});

test('forwarding rewrites delivery headers and preserves the original MIME body and subject', () => {
	const body = '--boundary\r\nContent-Type: application/octet-stream\r\n\r\nAAAA\r\n--boundary--\r\n';
	const raw = 'From: <original@example.com>\r\nTo: <admin@example.net>\r\nBcc: <undisclosed@example.net>\r\n'
		+ 'DKIM-Signature: old\r\nSubject: Test\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed;\r\n'
		+ ' boundary="boundary"\r\n\r\n' + body;
	const parsed = { from: { address: 'original@example.com' }, replyTo: [{ address: 'reply@example.com' }] };
	const forwarded = buildQqForwardedMessage(raw, parsed, 'admin@example.net', config);
	assert.equal(forwarded.split('\r\n\r\n', 2)[1], '--boundary\r\nContent-Type: application/octet-stream');
	assert.ok(forwarded.endsWith('\r\n\r\n' + body));
	assert.match(forwarded, /From: Cloud Mail <sender@qq\.com>\r\nTo: <reader@qq\.com>/);
	assert.match(forwarded, /Subject: Test\r\nMIME-Version: 1\.0\r\nContent-Type: multipart\/mixed;\r\n boundary="boundary"/);
	assert.match(forwarded, /Reply-To: <reply@example\.com>/);
	assert.match(forwarded, /X-Original-To: <admin@example\.net>/);
	assert.doesNotMatch(forwarded, /\r\n(?:Bcc|DKIM-Signature):/i);
});

test('SMTP handles fragmented multiline replies and dot-stuffs the message before submission', async () => {
	const peer = mockSmtp();
	await sendQqSmtp(peer.socket, config, 'Subject: 中文\n\n.first\n.\nlast');
	assert.deepEqual(peer.commands, [
		'EHLO qq.com\r\n', 'AUTH LOGIN\r\n', btoa(config.username) + '\r\n',
		btoa(config.authorizationCode) + '\r\n', 'MAIL FROM:<sender@qq.com> BODY=8BITMIME SMTPUTF8\r\n',
		'RCPT TO:<reader@qq.com>\r\n', 'DATA\r\n',
		'Subject: 中文\r\n\r\n..first\r\n..\r\nlast\r\n.\r\n'
	]);
	assert.equal(peer.isClosed(), true);
});

test('SMTP stops before the message on bad authentication and reports only the stage and code', async () => {
	const peer = mockSmtp({ authReply: '535 confidential diagnostic\r\n' });
	await assert.rejects(sendQqSmtp(peer.socket, config, 'Subject: Test'), {
		message: 'QQ SMTP: AUTH authorization code rejected (535)'
	});
	assert.equal(peer.commands.length, 4);
	assert.equal(peer.isClosed(), true);
});
