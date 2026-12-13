import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
const require = createRequire(import.meta.url);
const { JSDOM } = createRequire(require.resolve('jest-environment-jsdom'))('jsdom');
const dom = new JSDOM('<!doctype html><html><head></head><body><div id="root"></div></body></html>', { url: 'http://localhost/?viewMode=docs' });
dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.HTMLInputElement = dom.window.HTMLInputElement;
globalThis.MutationObserver = dom.window.MutationObserver;
dom.window.HTMLElement.prototype.attachEvent = () => {};
dom.window.HTMLElement.prototype.detachEvent = () => {};
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const vite = await createServer({ configFile: false, plugins: [react()], ssr: { noExternal: ['keycloakify', '@dtx/ui', '@base-ui/react'] }, server: { middlewareMode: true }, appType: 'custom' });
const stories = await vite.ssrLoadModule('/src/login/KcPage.stories.tsx');
const KcPage = (await vite.ssrLoadModule('/src/login/KcPage.tsx')).default;
const root = createRoot(document.getElementById('root'));
after(async () => { await act(() => root.unmount()); await vite.close(); dom.window.close(); });
for (const name of ['LoginVi', 'LoginEn', 'ResetVi', 'ResetEn', 'UpdateVi', 'UpdateEn', 'TemporaryPasswordEn', 'ErrorVi', 'ErrorEn', 'InfoVi', 'InfoEn', 'ExpiredVi', 'ExpiredEn']) {
  test(`${name} renders with language links`, async () => {
    await act(async () => { root.render(React.createElement(KcPage, { ...stories[name].args, key: name })); await new Promise(resolve => setTimeout(resolve, 30)); });
    assert.ok(document.querySelector('main h1'));
    assert.ok(document.querySelector('a[href="?kc_locale=vi"]'));
    assert.ok(document.querySelector('a[href="?kc_locale=en"]'));
  });
}
test('login shows Keycloak error', async () => {
  await act(async () => { root.render(React.createElement(KcPage, { ...stories.WrongPasswordEn.args, key: 'error' })); });
  assert.match(document.querySelector('[role="alert"]').textContent, /Invalid username or password/);
});

test('login has no reset entry and update form posts in English', async () => {
  await act(async () => { root.render(React.createElement(KcPage, { ...stories.LoginEn.args, key: 'locale-login' })); });
  assert.equal(new URL(document.querySelector('#kc-form-login').action).searchParams.get('kc_locale'), 'en');
  assert.equal([...document.querySelectorAll('a')].some(a => /forgot|reset/i.test(a.textContent)), false);
  assert.equal(JSON.parse(readFileSync(new URL('../../../../docker/keycloak/pm-realm.json', import.meta.url), 'utf8')).resetPasswordAllowed, false);
  await act(async () => { root.render(React.createElement(KcPage, { ...stories.UpdateEn.args, key: 'locale-update' })); });
  const form = document.querySelector('main form');
  assert.equal(form.method, 'post');
  assert.equal(new URL(form.action).searchParams.get('kc_locale'), 'en');
  assert.ok(form.querySelector('[name="password-new"]'));
  assert.ok(form.querySelector('[name="password-confirm"]'));
  for (const id of ['password-new', 'password-confirm']) {
    const button = form.querySelector(`button[aria-controls="${id}"]`);
    await act(async () => button.click());
    assert.equal(form.querySelector(`#${id}`).type, 'text');
  }
});

test('update password field errors appear in an alert', async () => {
  const context = stories.UpdateEn.args.kcContext;
  const messagesPerField = { ...context.messagesPerField, existsError: (...fields) => fields.includes('password'), get: () => 'Password is too short', getFirstError: () => 'Password is too short' };
  await act(async () => { root.render(React.createElement(KcPage, { kcContext: { ...context, messagesPerField }, key: 'update-error' })); });
  assert.match(document.querySelector('[role="alert"]').textContent, /Password is too short/);
  assert.equal(document.querySelector('#password-new').getAttribute('aria-invalid'), 'true');
});

test('Vietnamese messages include every legacy server translation', async () => {
  const translations = (await vite.ssrLoadModule('/src/login/vi.ts')).default;
  const source = readFileSync(new URL('../../../../docker/keycloak/themes/pm/login/messages/messages_vi.properties', import.meta.url), 'utf8');
  const entries = source.split(/\r?\n/).filter(line => line && !line.startsWith('#')).map(line => { const i = line.indexOf('='); return [line.slice(0, i), line.slice(i + 1)]; });
  for (const [key, value] of entries) assert.equal(translations[key], value.replaceAll("''", "'"), key);
  assert.equal(translations.clientNotFoundMessage, 'Không tìm thấy ứng dụng.');
});

test('password toggle updates its accessible name and input type', async () => {
  await act(async () => { root.render(React.createElement(KcPage, { ...stories.LoginEn.args, key: 'toggle' })); });
  const button = document.querySelector('button[aria-controls="password"]');
  const before = button.getAttribute('aria-label');
  await act(async () => button.click());
  assert.equal(document.querySelector('#password').type, 'text');
  assert.notEqual(button.getAttribute('aria-label'), before);
});

test('standalone message pages show an alert and language order is stable', async () => {
  for (const name of ['ErrorVi', 'InfoVi']) {
    const context = stories[name].args.kcContext;
    const locale = { ...context.locale, supported: [...context.locale.supported].reverse() };
    await act(async () => { root.render(React.createElement(KcPage, { kcContext: { ...context, locale }, key: name })); await new Promise(resolve => setTimeout(resolve, 30)); });
    const alert = document.querySelector('[role="alert"]');
    assert.ok(alert?.querySelector('.theme-message-icon'));
    assert.match(alert.textContent, new RegExp(context.message.summary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.deepEqual([...document.querySelectorAll('.theme-languages a')].map(a => a.lang), ['vi', 'en']);
  }
});
