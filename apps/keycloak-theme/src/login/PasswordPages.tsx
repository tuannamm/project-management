import { Button, Input } from '@dtx/ui';
import { getKcClsx } from 'keycloakify/login/lib/kcClsx';
import { PasswordWrapper } from './Login';
import { kcSanitize } from 'keycloakify/lib/kcSanitize';
import type { KcContext } from 'keycloakify/login/KcContext';
import type { I18n } from 'keycloakify/login/i18n';
import type { PageProps } from 'keycloakify/login/pages/PageProps';

type ResetProps = PageProps<Extract<KcContext, { pageId: 'login-reset-password.ftl' }>, I18n>;
type UpdateProps = PageProps<Extract<KcContext, { pageId: 'login-update-password.ftl' }>, I18n>;
export function ResetPassword({ kcContext: c, i18n, Template, ...rest }: ResetProps) {
  return <Template kcContext={c} i18n={i18n} {...rest} headerNode={i18n.msg('errorTitle')}>
    <p>{i18n.msg('helpFooter' as never)}</p><a href={c.url.loginUrl}>{i18n.msg('backToLogin')}</a>
  </Template>;
}
export function UpdatePassword({ kcContext: c, i18n, Template, ...rest }: UpdateProps) {
  const hasError = c.messagesPerField.existsError('password', 'password-confirm');
  const { kcClsx } = getKcClsx({ doUseDefaultCss: rest.doUseDefaultCss, classes: rest.classes });
  return <Template kcContext={c} i18n={i18n} {...rest} headerNode={i18n.msg('updatePasswordTitle')} displayMessage={!hasError}>
    {hasError && <div className="theme-message" role="alert"><span aria-hidden="true" className="theme-message-icon">!</span><span dangerouslySetInnerHTML={{ __html: kcSanitize(c.messagesPerField.getFirstError('password', 'password-confirm')) }}/></div>}
    <p className="theme-subtitle">{i18n.msg('passwordRequirementsHint' as never)}</p>
    <form action={c.url.loginAction} method="post">{(['password-new', 'password-confirm'] as const).map(id => {
      const field = id === 'password-new' ? 'password' : id;
      const error = c.messagesPerField.existsError(field);
      return <div key={id}><label htmlFor={id}>{i18n.msg(id === 'password-new' ? 'passwordNew' : 'passwordConfirm')}</label><PasswordWrapper kcClsx={kcClsx} i18n={i18n} passwordInputId={id}><Input id={id} name={id} type="password" autoComplete="new-password" aria-invalid={error} aria-describedby={error ? `input-error-${id}` : undefined}/></PasswordWrapper>{error && <span id={`input-error-${id}`} aria-live="polite" dangerouslySetInnerHTML={{ __html: kcSanitize(c.messagesPerField.get(field)) }}/>}</div>;
    })}<div className="checkbox"><label><input type="checkbox" name="logout-sessions" value="on"/>{i18n.msg('logoutOtherSessions')}</label></div><Button type="submit">{i18n.msg('doSubmit')}</Button>{c.isAppInitiatedAction && <button type="submit" name="cancel-aia" value="true">{i18n.msg('doCancel')}</button>}</form>
  </Template>;
}
