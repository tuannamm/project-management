import { kcSanitize } from 'keycloakify/lib/kcSanitize';
import type { KcContext } from 'keycloakify/login/KcContext';
import type { I18n } from 'keycloakify/login/i18n';
import type { PageProps } from 'keycloakify/login/pages/PageProps';

export function ErrorPage({ kcContext: c, i18n, Template, ...rest }: PageProps<Extract<KcContext, { pageId: 'error.ftl' }>, I18n>) {
  return <Template kcContext={c} i18n={i18n} {...rest} displayMessage={false} headerNode={i18n.msg('errorTitle')}>
    <div id="kc-error-message"><div className="theme-message theme-message-error" role="alert"><span className="theme-message-icon" aria-hidden="true">!</span><span dangerouslySetInnerHTML={{ __html: kcSanitize(c.message.summary) }}/></div>
      {!c.skipLink && c.client?.baseUrl && <p><a id="backToApplication" href={c.client.baseUrl}>{i18n.msg('backToApplication')}</a></p>}
    </div>
  </Template>;
}
export function Info({ kcContext: c, i18n, Template, ...rest }: PageProps<Extract<KcContext, { pageId: 'info.ftl' }>, I18n>) {
  const summary = `${c.message.summary?.trim() ?? ''}${c.requiredActions ? ` <b>${c.requiredActions.map(action => i18n.advancedMsgStr(`requiredAction.${action}`)).join(', ')}</b>` : ''}`;
  const href = c.pageRedirectUri || c.actionUri || c.client.baseUrl;
  return <Template kcContext={c} i18n={i18n} {...rest} displayMessage={false} headerNode={<span dangerouslySetInnerHTML={{ __html: kcSanitize(c.messageHeader ? i18n.advancedMsgStr(c.messageHeader) : c.message.summary) }}/> }>
    <div id="kc-info-message"><div className={`theme-message theme-message-${c.message.type}`} role="alert"><span className="theme-message-icon" aria-hidden="true">{c.message.type === 'error' ? '!' : 'i'}</span><span dangerouslySetInnerHTML={{ __html: kcSanitize(summary) }}/></div>
      {!c.skipLink && href && <p><a href={href}>{i18n.msg(!c.pageRedirectUri && c.actionUri ? 'proceedWithAction' : 'backToApplication')}</a></p>}
    </div>
  </Template>;
}
