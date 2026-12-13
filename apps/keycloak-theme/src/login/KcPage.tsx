import { Suspense } from 'react';
import DefaultPage from 'keycloakify/login/DefaultPage';
import Template from './Template';
import UserProfileFormFields from 'keycloakify/login/UserProfileFormFields';
import { useI18n } from './i18n';
import type { KcContext } from 'keycloakify/login/KcContext';
import Login from './Login';
import { ResetPassword, UpdatePassword } from './PasswordPages';
import ErrorPage from 'keycloakify/login/pages/Error';
import Info from 'keycloakify/login/pages/Info';
import Expired from 'keycloakify/login/pages/LoginPageExpired';
export default function KcPage({ kcContext: originalContext }: { kcContext: KcContext }) {
  const language = originalContext.realm.internationalizationEnabled ? originalContext.locale?.currentLanguageTag : undefined;
  const withLocale = (url: string) => {
    if (!language) return url;
    const result = new URL(url, window.location.href);
    result.searchParams.set('kc_locale', language);
    return result.href;
  };
  const kcContext = language ? { ...originalContext, url: { ...originalContext.url, loginAction: withLocale(originalContext.url.loginAction), loginUrl: withLocale(originalContext.url.loginUrl), ...('loginResetCredentialsUrl' in originalContext.url ? { loginResetCredentialsUrl: withLocale(originalContext.url.loginResetCredentialsUrl) } : {}) } } as KcContext : originalContext;
  const { i18n } = useI18n({ kcContext: originalContext });
  const common = { i18n, Template, doUseDefaultCss: true };
  switch (kcContext.pageId) {
    case 'login.ftl': return <Login kcContext={kcContext} {...common} />;
    case 'login-reset-password.ftl': return <ResetPassword kcContext={kcContext} {...common} />;
    case 'login-update-password.ftl': return <UpdatePassword kcContext={kcContext} {...common} />;
    case 'error.ftl': return <ErrorPage kcContext={kcContext} {...common} />;
    case 'info.ftl': return <Info kcContext={kcContext} {...common} />;
    case 'login-page-expired.ftl': return <Expired kcContext={kcContext} {...common} />;
    default: return <Suspense><DefaultPage kcContext={kcContext} {...common} UserProfileFormFields={UserProfileFormFields} doMakeUserConfirmPassword /></Suspense>;
  }
}
