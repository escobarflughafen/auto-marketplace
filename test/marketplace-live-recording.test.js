'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { redactionReason, sensitiveField, stripScripts } = require('../scripts/marketplace-live-recording');
const { summarizeState } = require('../scripts/marketplace-live-sessions');

test('recorder never keeps text typed into login, password or code fields', () => {
  assert.equal(sensitiveField({ type: 'password' }), 'password field');
  assert.equal(sensitiveField({ type: 'text', name: 'pass' }), 'password field');
  assert.equal(sensitiveField({ type: 'text', autocomplete: 'current-password' }), 'password field');
  assert.equal(sensitiveField({ type: 'email' }), 'login identifier field');
  assert.equal(sensitiveField({ type: 'text', name: 'email' }), 'login identifier field');
  assert.equal(sensitiveField({ type: 'text', autocomplete: 'username' }), 'login identifier field');
  assert.equal(sensitiveField({ type: 'text', autocomplete: 'one-time-code' }), 'verification code field');
  assert.equal(sensitiveField({ type: 'text', name: 'approvals_code' }), 'verification code field');
  assert.equal(sensitiveField({ type: 'text', ariaLabel: 'Email or phone number' }), 'login field');
  assert.equal(sensitiveField({ type: 'search', name: 'q', ariaLabel: 'Search Marketplace' }), '', 'search text is kept');
  assert.equal(sensitiveField(null), '');
});

test('recorded HTML has script bodies and password values removed', () => {
  const html = '<html><script>var token="SECRET_DTSG"</script><script src="a.js"></script><input type="password" value="hunter2"><p>ok</p></html>';
  const out = stripScripts(html);
  assert.ok(!out.includes('SECRET_DTSG'));
  assert.ok(!out.includes('hunter2'));
  assert.ok(out.includes('<script src="a.js">'));
  assert.ok(out.includes('<p>ok</p>'));
});

test('session summary says whether Facebook is signed in without exposing values', () => {
  const future = Date.now() / 1000 + 86400;
  const s = summarizeState({ cookies: [
    { name: 'c_user', value: '1000123', domain: '.facebook.com', expires: future },
    { name: 'xs', value: 'secret', domain: '.facebook.com', expires: future },
    { name: 'NID', value: 'g', domain: '.google.com', expires: -1 },
  ], origins: [{ origin: 'https://www.facebook.com', localStorage: [] }] });
  assert.equal(s.facebookLoggedIn, true);
  assert.equal(s.cookieCount, 3);
  assert.deepEqual(s.domains, ['facebook.com', 'google.com']);
  assert.ok(!JSON.stringify(s).includes('secret') && !JSON.stringify(s).includes('1000123'), 'no cookie values in the summary');
  assert.equal(summarizeState({ cookies: [{ name: 'c_user', value: '1', domain: '.facebook.com', expires: 1 }] }).facebookLoggedIn, false, 'expired login is not signed in');
});

test('typed text is kept only for fields known to be ordinary text boxes', () => {
  assert.equal(redactionReason({ tag: 'input', type: 'search', name: 'q' }), '', 'search box kept');
  assert.equal(redactionReason({ tag: 'textarea', type: '' }), '', 'message box kept');
  assert.equal(redactionReason(null), 'unknown field', 'nothing focused: redacted');
  assert.equal(redactionReason({ tag: 'div', type: '' }), 'unknown field', 'focus on a layer, as when a click misses the field: redacted');
  assert.equal(redactionReason({ tag: 'iframe', type: '' }), 'unknown field', 'a field inside a frame cannot be checked: redacted');
  assert.equal(redactionReason({ tag: 'div', type: '', editable: true }), 'unknown field');
  assert.equal(redactionReason({ tag: 'input', type: 'text', name: 'name', formHasPassword: true }), 'field in a login form');
  assert.equal(redactionReason({ tag: 'input', type: 'password' }), 'password field');
});
