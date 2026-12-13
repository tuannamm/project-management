import { Button, Input } from '@dtx/ui';
import { kcSanitize } from 'keycloakify/lib/kcSanitize';
import type { KcContext } from 'keycloakify/login/KcContext';
import type { I18n } from 'keycloakify/login/i18n';
import type { PageProps } from 'keycloakify/login/pages/PageProps';

type ResetProps = PageProps<Extract<KcContext, { pageId: 'login-reset-password.ftl' }>, I18n>;
type UpdateProps = PageProps<Extract<KcContext, { pageId: 'login-update-password.ftl' }>, I18n>;
export function ResetPassword({ kcContext: c, i18n, Template, ...rest }: ResetProps) {
  const error = c.messagesPerField.existsError('username');
  return <Template kcContext={c} i18n={i18n} {...rest} headerNode={i18n.msg('emailForgotTitle')} displayMessage={!error}>
    <p>{i18n.msg(c.realm.duplicateEmailsAllowed ? 'emailInstructionUsername' : 'emailInstruction')}</p>
    <form action={c.url.loginAction} method="post"><div><label htmlFor="username">{i18n.msg(!c.realm.loginWithEmailAllowed ? 'username' : c.realm.registrationEmailAsUsername ? 'email' : 'usernameOrEmail')}</label><Input id="username" name="username" autoComplete="username" defaultValue={c.auth.attemptedUsername ?? ''} aria-invalid={error} aria-describedby={error ? 'input-error-username' : undefined}/>{error && <span id="input-error-username" aria-live="polite" dangerouslySetInnerHTML={{ __html: kcSanitize(c.messagesPerField.get('username')) }} />}</div><Button type="submit">{i18n.msg('doSubmit')}</Button><a href={c.url.loginUrl}>{i18n.msg('backToLogin')}</a></form>
  </Template>;
}
export function UpdatePassword({ kcContext: c, i18n, Template, ...rest }: UpdateProps) {
  const hasError = c.messagesPerField.existsError('password', 'password-confirm');
  return <Template kcContext={c} i18n={i18n} {...rest} headerNode={i18n.msg('updatePasswordTitle')} displayMessage={!hasError}>
    <form action={c.url.loginAction} method="post">{(['password-new', 'password-confirm'] as const).map(id => {
      const field = id === 'password-new' ? 'password' : id;
      const error = c.messagesPerField.existsError(field);
      return <div key={id}><label htmlFor={id}>{i18n.msg(id === 'password-new' ? 'passwordNew' : 'passwordConfirm')}</label><Input id={id} name={id} type="password" autoComplete="new-password" aria-invalid={error} aria-describedby={error ? `input-error-${id}` : undefined}/>{error && <span id={`input-error-${id}`} aria-live="polite" dangerouslySetInnerHTML={{ __html: kcSanitize(c.messagesPerField.get(field)) }}/>}</div>;
    })}<label><input type="checkbox" name="logout-sessions" value="on"/>{i18n.msg('logoutOtherSessions')}</label><Button type="submit">{i18n.msg('doSubmit')}</Button>{c.isAppInitiatedAction && <button type="submit" name="cancel-aia" value="true">{i18n.msg('doCancel')}</button>}</form>
  </Template>;
}
