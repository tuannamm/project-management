import { useEffect } from 'react';
import { kcSanitize } from 'keycloakify/lib/kcSanitize';
import type { TemplateProps } from 'keycloakify/login/TemplateProps';
import type { KcContext } from 'keycloakify/login/KcContext';
import type { I18n } from 'keycloakify/login/i18n';

export default function Template({ kcContext, i18n, headerNode, children, displayMessage = true, displayInfo, infoNode, socialProvidersNode }: TemplateProps<KcContext, I18n>) {
  const { msg, currentLanguage, enabledLanguages } = i18n;
  const language = currentLanguage.languageTag;
  useEffect(() => { document.documentElement.lang = language; }, [language]);
  return <div className="theme-shell" lang={language}>
    <aside className="theme-brand">
      <div><p className="theme-brand-title">{msg('productName' as never)}</p><p>{msg('productTagline' as never)}</p></div>
      <svg className="theme-art" viewBox="0 0 440 300" fill="none" aria-hidden="true"><rect x="45" y="38" width="310" height="205" rx="20" fill="white" fillOpacity=".12"/><rect x="72" y="66" width="185" height="12" rx="6" fill="white" fillOpacity=".8"/><rect x="72" y="98" width="236" height="9" rx="4.5" fill="white" fillOpacity=".3"/><rect x="72" y="124" width="165" height="9" rx="4.5" fill="white" fillOpacity=".3"/><rect x="173" y="154" width="210" height="100" rx="14" fill="white"/><circle cx="204" cy="187" r="12" fill="#A5CB1F"/><path d="M199 187l4 4 7-9" stroke="#26385D" strokeWidth="3"/><rect x="228" y="178" width="122" height="8" rx="4" fill="#2582D7"/><rect x="228" y="197" width="86" height="8" rx="4" fill="#A8E5F5"/></svg>
    </aside>
    <main className="theme-main">
      {enabledLanguages.length > 1 && <nav className="theme-languages" aria-label={i18n.msgStr('languages')}>{enabledLanguages.filter(l => ['vi', 'en'].includes(l.languageTag)).map(l => <a href={l.href} key={l.languageTag} lang={l.languageTag} aria-current={language === l.languageTag ? 'true' : undefined}>{l.languageTag.toUpperCase()}</a>)}</nav>}
      <div className="theme-content"><header><h1>{headerNode}</h1></header>
      {displayMessage && kcContext.message && <div className={`theme-message theme-message-${kcContext.message.type}`} role="alert" dangerouslySetInnerHTML={{ __html: kcSanitize(kcContext.message.summary) }} />}
      {children}{socialProvidersNode}{displayInfo && <div className="theme-info">{infoNode}</div>}</div>
    </main>
  </div>;
}
