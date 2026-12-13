import { useEffect } from 'react';
import { kcSanitize } from 'keycloakify/lib/kcSanitize';
import type { TemplateProps } from 'keycloakify/login/TemplateProps';
import type { KcContext } from 'keycloakify/login/KcContext';
import type { I18n } from 'keycloakify/login/i18n';

function Product({ title }: { title: React.ReactNode }) {
  return <div className="theme-product"><span className="theme-mark" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="3" y="3" width="7" height="9" rx="2"/><rect x="14" y="3" width="7" height="5" rx="2"/><rect x="14" y="12" width="7" height="9" rx="2"/><rect x="3" y="16" width="7" height="5" rx="2"/></svg></span>{title}</div>;
}
export default function Template({ kcContext, i18n, headerNode, children, displayMessage = true, displayInfo, infoNode, socialProvidersNode }: TemplateProps<KcContext, I18n>) {
  const { msg, currentLanguage, enabledLanguages } = i18n;
  const t = (key: string) => msg(key as never);
  const language = currentLanguage.languageTag;
  useEffect(() => { document.documentElement.lang = language; }, [language]);
  return <div className="theme-shell" lang={language}>
    <aside className="theme-brand">
      <Product title={t('productName')}/>
      <div className="theme-hero"><h2>{t('heroTitle')}</h2><p>{t('heroText')}</p>
        <div className="theme-preview" aria-hidden="true"><div className="preview-card preview-tasks"><div className="preview-title">{t('tasksToday')}</div>{(['taskOne', 'taskTwo', 'taskThree'] as const).map((key, i) => <div className={`preview-task task-${i}`} key={key}><span className="preview-dot"/>{t(key)}<span className="preview-pill">{t(['statusDoing', 'statusDone', 'statusWaiting'][i])}</span></div>)}</div><div className="preview-card preview-progress"><div className="preview-title">{t('projectProgress')}</div><div className="preview-big">78% <span>▲ 12%</span></div><div className="preview-bars">{[35, 52, 44, 68, 80, 95].map((height, i) => <i key={i} style={{height: `${height}%`}}/>)}</div></div></div>
      </div>
      <div className="theme-features">{['featureOne', 'featureTwo', 'featureThree'].map(key => <span key={key}><span aria-hidden="true">✓</span> {t(key)}</span>)}</div>
    </aside>
    <main className="theme-main">
      <div className="theme-mobile-head"><div className="theme-mobile-row"><Product title={t('productName')}/>
      {enabledLanguages.length > 1 && <nav className="theme-languages" aria-label={i18n.msgStr('languages')}>{['vi', 'en'].flatMap(tag => enabledLanguages.filter(l => l.languageTag === tag)).map(l => <a href={l.href} key={l.languageTag} lang={l.languageTag} aria-current={language === l.languageTag ? 'true' : undefined}>{l.languageTag.toUpperCase()}</a>)}</nav>}</div><p>{t('mobileTagline')}</p></div>
      <div className="theme-content"><header><h1>{headerNode}</h1>{kcContext.pageId === 'login.ftl' && <p className="theme-subtitle">{t('welcome')}</p>}</header>
      {displayMessage && kcContext.message && <div className={`theme-message theme-message-${kcContext.message.type}`} role="alert"><span aria-hidden="true" className="theme-message-icon">{kcContext.message.type === 'error' ? '!' : 'i'}</span><span dangerouslySetInnerHTML={{ __html: kcSanitize(kcContext.message.summary) }} /></div>}
      {children}{socialProvidersNode}{displayInfo && <div className="theme-info">{infoNode}</div>}{kcContext.pageId === 'login.ftl' && <p className="theme-footer">{t('helpFooter')}</p>}</div>
    </main>
  </div>;
}
